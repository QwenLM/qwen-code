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
  exportArchivedSession,
  exportSession,
  refreshWorkspaceSessionCatalog,
  sessionActions,
  unarchiveSessionsData,
  updateSessionMetadata,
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
  expandWorkspace,
  archiveButtonFor,
  openArchiveSettings,
  switchSessionSource,
  enableChannelOrganization,
  setChannelCatalog,
  sessionAction,
  inlineSessionAction,
  selectSessionMenuItem,
  openSessionMenuItem,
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
  it('keeps primary active export on the primary action under session_export only', async () => {
    const exportResult = {
      content: '<p>primary export</p>',
      filename: 'primary.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_export'],
    };
    active.sessions.push({
      sessionId: 'primary-export',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary export',
    });
    active.exportSession.mockResolvedValue(exportResult);
    const secondaryExport = vi.fn().mockResolvedValue(exportResult);
    workspace.client.workspaceByCwd.mockImplementation((_cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue([]),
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
      createObjectURL: vi.fn(() => 'blob:primary-export'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderSidebar();
    await selectSessionMenuItem('Primary export', 'Export');
    await act(async () => {
      await active.exportSession.mock.results.at(-1)?.value;
    });

    expect(active.exportSession).toHaveBeenCalledWith('primary-export', 'html');
    expect(secondaryExport).not.toHaveBeenCalled();
    await vi.waitFor(
      () =>
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:primary-export'),
      { timeout: 2000 },
    );
  });

  it('does not infer secondary active export from session_export', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_export'],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'secondary-legacy-export',
                workspaceCwd: cwd,
                displayName: 'Secondary legacy export',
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

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await expandWorkspace('other');

    expect(
      inlineSessionAction('Secondary legacy export', 'Export'),
    ).toBeUndefined();
    const trigger = sessionAction('Secondary legacy export');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.includes('Export')),
    ).toBe(false);
  });

  it('applies configured, trusted archived actions without a stale-cwd fallback', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_archived_session_export'],
    };
    archived.sessions.push(
      {
        sessionId: 'primary-archived-controlled',
        workspaceCwd: '/tmp/project',
        displayName: 'Primary archived controlled',
        isArchived: true,
      },
      {
        sessionId: 'stale-archived-controlled',
        workspaceCwd: '/tmp/stale',
        displayName: 'Stale archived controlled',
        isArchived: true,
      },
    );

    archived.unarchiveSession.mockResolvedValueOnce(true);
    const onError = vi.fn();
    renderSidebar({
      onError,
      sessionActions: {
        items: ['details', 'archive', 'delete', 'export'],
      },
    });
    await openArchiveSettings();

    await act(async () => {
      click(inlineSessionAction('Primary archived controlled', 'Restore')!);
      await archived.unarchiveSession.mock.results.at(-1)?.value;
    });
    expect(archived.unarchiveSession).toHaveBeenCalledWith(
      'primary-archived-controlled',
    );
    expect(onError).not.toHaveBeenCalled();

    expect(sessionAction('Stale archived controlled')).toBeUndefined();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(exportArchivedSession).not.toHaveBeenCalled();
  });

  it('clears a secondary delete candidate after its workspace disappears', async () => {
    const primaryDelete = active.deleteSession;
    const secondaryDelete = vi.fn().mockResolvedValue({
      removed: ['secondary-delete'],
      notFound: [],
      errors: [],
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'secondary-delete',
                workspaceCwd: cwd,
                displayName: 'Secondary delete',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData:
        cwd === '/tmp/other' ? secondaryDelete : deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary delete', 'Delete');
    expect(document.body.textContent).toContain('Delete Session');

    const catalogWithoutSecondary = {
      ...capabilities,
      workspaces: capabilities.workspaces.filter(
        (entry) => entry.cwd !== '/tmp/other',
      ),
    };
    connection.capabilities = catalogWithoutSecondary;
    workspace.capabilities = catalogWithoutSecondary;
    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain('Delete Session');
    expect(secondaryDelete).not.toHaveBeenCalled();
    expect(primaryDelete).not.toHaveBeenCalled();
  });

  it('keeps legacy primary actions when capabilities omit the workspace catalog', async () => {
    const legacyCapabilities = {
      qwenCodeVersion: '1.2.3',
      workspaceCwd: '/tmp/project',
      features: ['session_archive', 'session_export', 'session_organization'],
    };
    connection.capabilities = legacyCapabilities;
    workspace.capabilities = legacyCapabilities;
    active.sessions.push({
      sessionId: 'legacy-primary',
      workspaceCwd: '/tmp/project',
      displayName: 'Legacy primary',
    });

    renderSidebar({
      // App normalizes an omitted capabilities.workspaces field to [].
      workspaces: [],
      sessionActions: {
        items: [
          'rename',
          'details',
          'pin',
          'group',
          'archive',
          'export',
          'delete',
        ],
        inlineItems: ['rename', 'pin', 'export', 'delete'],
      },
    });
    await expandWorkspace('project');

    expect(inlineSessionAction('Legacy primary', 'Rename')).toBeUndefined();
    expect(inlineSessionAction('Legacy primary', 'Pin')).toBeDefined();
    expect(
      (await openSessionMenuItem('Legacy primary', 'Archive')).hasAttribute(
        'data-disabled',
      ),
    ).toBe(false);
    expect(
      inlineSessionAction('Legacy primary', 'Export conversation record'),
    ).toBeDefined();
    expect(inlineSessionAction('Legacy primary', 'Delete')?.disabled).toBe(
      false,
    );
    expect(sessionAction('Legacy primary')).toBeDefined();
    expect(
      inlineSessionAction('Legacy primary', 'Pin')
        ?.closest<HTMLElement>('[class*="sessionMetaSlot"]')
        ?.style.getPropertyValue('--session-actions-width'),
    ).toBe('104px');
  });

  it('fails closed for an explicit primary cwd that disappears from the catalog', async () => {
    const primaryOnlyCatalog = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_export',
      ],
      workspaces: capabilities.workspaces.filter((entry) => entry.primary),
    };
    connection.capabilities = primaryOnlyCatalog;
    workspace.capabilities = primaryOnlyCatalog;
    active.sessions.push(
      {
        sessionId: 'explicit-primary-stale',
        workspaceCwd: '/tmp/project',
        displayName: 'Explicit primary stale',
      },
      {
        sessionId: 'implicit-primary-fallback',
        displayName: 'Implicit primary fallback',
      },
    );

    const mutationActions = {
      items: ['rename', 'pin', 'group', 'archive', 'export', 'delete'] as const,
      inlineItems: ['rename', 'pin', 'export', 'delete'] as const,
    };
    renderSidebar({ sessionActions: mutationActions });
    await expandWorkspace('project');
    await act(async () => {
      click(inlineSessionAction('Explicit primary stale', 'Delete')!);
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Delete Session');

    const catalogWithoutPrimary = {
      ...primaryOnlyCatalog,
      workspaces: [],
    };
    connection.capabilities = catalogWithoutPrimary;
    workspace.capabilities = catalogWithoutPrimary;
    renderSidebar({ sessionActions: mutationActions });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain('Delete Session');
    expect(sessionAction('Explicit primary stale')).toBeUndefined();
    expect(
      inlineSessionAction('Explicit primary stale', 'Pin'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Explicit primary stale', 'Delete'),
    ).toBeUndefined();
    expect(archiveButtonFor('Explicit primary stale')).toBeUndefined();
    expect(
      inlineSessionAction('Explicit primary stale', 'Export'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Implicit primary fallback', 'Delete'),
    ).toBeDefined();
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(active.archiveSession).not.toHaveBeenCalled();
    expect(active.exportSession).not.toHaveBeenCalled();
  });

  it('treats a no-cwd primary row as current when the connection cwd is omitted', async () => {
    connection.sessionId = 'current-no-cwd';
    connection.workspaceCwd = '';
    active.sessions.push({
      sessionId: 'current-no-cwd',
      displayName: 'Current no-cwd primary',
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'current-no-cwd',
              workspaceCwd: cwd,
              displayName: 'Equal-id secondary',
            },
          ]
        : [],
    );

    renderSidebar({
      sessionActions: {
        items: ['rename', 'archive', 'delete'],
        inlineItems: ['rename', 'delete'],
      },
    });
    await expandWorkspace('project');
    await expandWorkspace('other');

    const rename = inlineSessionAction('Current no-cwd primary', 'Rename');
    const remove = inlineSessionAction('Current no-cwd primary', 'Delete');
    expect(rename?.disabled).toBe(false);
    // Current-session delete is allowed while the session is idle (#12619).
    expect(remove?.disabled).toBe(false);
    const archive = await openSessionMenuItem(
      'Current no-cwd primary',
      'Archive',
    );
    expect(archive.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      click(archive);
      await Promise.resolve();
    });
    expect(
      (await openSessionMenuItem('Equal-id secondary', 'Archive')).hasAttribute(
        'data-disabled',
      ),
    ).toBe(false);

    expect(active.archiveSession).not.toHaveBeenCalled();

    // Delete is the inverse of archive for the current row: enabled while
    // idle, and clicking it opens the confirmation dialog (#12619).
    await act(async () => {
      click(remove!);
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Delete Session');
    // Opening the confirmation must not delete anything by itself.
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it('deduplicates pending no-cwd primary renames and clears the busy identity afterward', async () => {
    let resolveFirstRename!: () => void;
    connection.sessionId = 'rename-no-cwd';
    connection.workspaceCwd = '';
    active.sessions.push({
      sessionId: 'rename-no-cwd',
      displayName: 'Rename no-cwd primary',
    });
    sessionActions.renameSession
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstRename = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    expect(
      inlineSessionAction('Rename no-cwd primary', 'Rename')?.disabled,
    ).toBe(false);
    await act(async () => {
      click(inlineSessionAction('Rename no-cwd primary', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    const form = input!.closest('form')!;
    await act(async () => {
      setInputValue(input!, 'First rename');
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(sessionActions.renameSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(sessionActions.renameSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstRename();
      await sessionActions.renameSession.mock.results[0]?.value;
      await Promise.resolve();
    });

    await act(async () => {
      click(inlineSessionAction('Rename no-cwd primary', 'Rename')!);
      await Promise.resolve();
    });
    const secondInput = container.querySelector<HTMLInputElement>('input');
    expect(secondInput).not.toBeNull();
    await act(async () => {
      setInputValue(secondInput!, 'Second rename');
      secondInput!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await sessionActions.renameSession.mock.results[1]?.value;
    });
    expect(sessionActions.renameSession).toHaveBeenCalledTimes(2);
  });

  it('renames a non-current session through its workspace route', async () => {
    const onLoadSession = vi.fn();
    connection.sessionId = 'current-session';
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
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
      onLoadSession,
    });
    await expandWorkspace('project');

    const rename = inlineSessionAction('Other session', 'Rename');
    expect(rename?.disabled).toBe(false);
    await act(async () => {
      click(rename!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'Renamed other session');
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      input!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await updateSessionMetadata.mock.results.at(-1)?.value;
    });

    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/project',
    );
    expect(updateSessionMetadata).toHaveBeenCalledWith('other-session', {
      displayName: 'Renamed other session',
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/project',
    );
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
    expect(onLoadSession).not.toHaveBeenCalled();
  });

  it('does not expand the session preview while renaming a visible row', async () => {
    connection.sessionId = 'current-session';
    active.sessions.push(
      ...Array.from({ length: 7 }, (_, index) => ({
        sessionId: `preview-session-${index + 1}`,
        workspaceCwd: '/tmp/project',
        displayName: `Preview session ${index + 1}`,
      })),
    );
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    const sessionRows = () =>
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]');
    expect(sessionRows()).toHaveLength(5);

    await act(async () => {
      click(inlineSessionAction('Preview session 1', 'Rename')!);
      await Promise.resolve();
    });

    expect(container.querySelector('input')).not.toBeNull();
    // The edited row stays mounted inside the five-row preview; renaming it
    // must not pull the other two sessions into the DOM.
    expect(sessionRows()).toHaveLength(5);
    expect(
      Array.from(container.querySelectorAll('button')).some((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      ),
    ).toBe(true);
    expect(container.textContent).not.toContain('Preview session 6');
  });

  it('keeps a typed draft when the group catalog arrives mid-edit', async () => {
    const organizationCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizationCapabilities;
    workspace.capabilities = organizationCapabilities;
    connection.sessionId = 'current-session';
    active.sessions.push(
      ...Array.from({ length: 6 }, (_, index) => ({
        sessionId: `draft-session-${index + 1}`,
        workspaceCwd: '/tmp/project',
        displayName: `Draft session ${index + 1}`,
        isPinned: false,
      })),
    );
    let resolveGroups!: (value: unknown) => void;
    workspaceActions.listSessionGroups.mockReturnValue(
      new Promise((resolve) => {
        resolveGroups = resolve;
      }),
    );
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    await act(async () => {
      click(inlineSessionAction('Draft session 5', 'Rename')!);
      await Promise.resolve();
    });
    const inputBefore = container.querySelector<HTMLInputElement>('input');
    expect(inputBefore).not.toBeNull();
    await act(async () => {
      setInputValue(inputBefore!, 'My unsaved draft');
      await Promise.resolve();
    });
    expect(
      container.querySelector('[class*="sessionGroupSection"]'),
    ).toBeNull();

    // The first non-empty group catalog switches the flat list to grouped
    // sections, which remounts the edited row.
    await act(async () => {
      resolveGroups({
        groups: [{ id: 'group-1', name: 'Group 1', color: 'blue' }],
        colorOptions: ['blue'],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('[class*="sessionGroupSection"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Group 1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Ungrouped"]'),
    ).not.toBeNull();
    const inputAfter = container.querySelector<HTMLInputElement>('input');
    // The structure switch remounts the row; the draft must come from the
    // parent's store rather than the new editor's initial state.
    expect(inputAfter?.closest('section')?.getAttribute('aria-label')).toBe(
      'Ungrouped',
    );
    expect(inputAfter).not.toBe(inputBefore);
    expect(inputAfter?.value).toBe('My unsaved draft');
  });

  it('keeps a pinned channel rename draft when the channel list reorders', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    let channelSessions: DaemonSessionSummary[] = Array.from(
      { length: 6 },
      (_, index) => ({
        sessionId: `channel-pinned-${index + 1}`,
        displayName: `Channel pinned ${index + 1}`,
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
        isPinned: true,
      }),
    );
    useSessions.mockImplementation(
      (options?: {
        archiveState?: string;
        sourceType?: string;
        group?: string;
      }) => {
        if (options?.archiveState === 'archived') return archived;
        if (options?.sourceType === 'channel' || options?.group === 'pinned') {
          return { ...active, sessions: channelSessions };
        }
        return { ...active, sessions: [] };
      },
    );
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await switchSessionSource('Channels');

    await act(async () => {
      click(inlineSessionAction('Channel pinned 5', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'My channel draft');
      await Promise.resolve();
    });

    // Another session's activity moves ahead of the edited pinned row. The
    // Pinned section is not rendered in Channels, so a refresh must reveal
    // the row in the channel section instead of truncating it.
    channelSessions = [
      channelSessions[5]!,
      channelSessions[0]!,
      channelSessions[1]!,
      channelSessions[2]!,
      channelSessions[3]!,
      channelSessions[4]!,
    ];
    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe(
      'My channel draft',
    );
  });
});
