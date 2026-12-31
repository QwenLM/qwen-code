// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { type DaemonSessionGroupCatalog } from '@qwen-code/sdk/daemon';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  active,
  archived,
  capabilities,
  connection,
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
  click,
  ensureWorkspaceExpanded,
  expandWorkspace,
  openArchiveSettings,
  switchSessionSource,
  enableChannelOrganization,
  settleGroupsCatalog,
  sessionAction,
  selectSessionMenuItem,
  openSessionMenuItem,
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

describe('WebShellSidebar session split action', () => {
  // A bound task row is only reachable with source metadata off: the sidebar's
  // own catalog read is the `default` source, which excludes scheduled_task.
  it.each([
    { sourceType: 'default', stripSourceMetadata: false },
    { sourceType: 'scheduled_task', stripSourceMetadata: true },
  ])(
    'offers a dropdown-only action for a $sourceType session',
    async ({ sourceType, stripSourceMetadata }) => {
      if (stripSourceMetadata) {
        connection.capabilities = {
          ...capabilities,
          features: capabilities.features.filter(
            (feature) => feature !== 'session_source_metadata',
          ),
        };
        workspace.capabilities = connection.capabilities;
      }
      active.sessions.push({
        sessionId: 'target',
        workspaceCwd: '/tmp/project',
        displayName: 'Target session',
        sourceType,
      });
      const onAddSessionToSplitView = vi.fn();
      const onLoadSession = vi.fn();
      renderSidebar({
        canOpenSplitView: true,
        onAddSessionToSplitView,
        onLoadSession,
        sessionActions: { items: ['split'] },
      });
      await ensureWorkspaceExpanded('project');
      await selectSessionMenuItem('Target session', 'Add to Split View');
      expect(onAddSessionToSplitView).toHaveBeenCalledExactlyOnceWith('target');
      expect(onLoadSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: 'small screens', canOpenSplitView: false },
    { label: 'missing callback', onAddSessionToSplitView: undefined },
    {
      label: 'action allowlist',
      sessionActions: { items: ['rename'] as const },
    },
  ])(
    'hides the split action for $label',
    async ({ label: _, ...overrides }) => {
      active.sessions.push({
        sessionId: 'target',
        workspaceCwd: '/tmp/project',
        displayName: 'Target session',
      });
      renderSidebar({
        canOpenSplitView: true,
        onAddSessionToSplitView: vi.fn(),
        ...overrides,
      });
      await ensureWorkspaceExpanded('project');
      expect(await openSessionMenuItems('Target session')).not.toContain(
        'Add to Split View',
      );
    },
  );

  it('disables adding a new session at the six-pane limit', async () => {
    active.sessions.push({
      sessionId: 'target',
      workspaceCwd: '/tmp/project',
      displayName: 'Target session',
    });
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView,
      splitSessionIds: ['s1', 's2', 's3', 's4', 's5', 's6'],
    });
    await ensureWorkspaceExpanded('project');
    const item = await openSessionMenuItem(
      'Target session',
      'Add to Split View',
    );
    expect(item.getAttribute('data-disabled')).not.toBeNull();
    // Sidebar-specific capacity message (not the overview's "select at
    // most N"): it names the cause and the remedy.
    expect(item.title).toBe(
      'Split View already shows 6 sessions — close a pane to add another',
    );
    await act(async () => click(item));
    expect(onAddSessionToSplitView).not.toHaveBeenCalled();
  });

  it('disables adding the current session while the split is closed', async () => {
    connection.sessionId = 'current-session';
    active.sessions.push({
      sessionId: 'current-session',
      workspaceCwd: '/tmp/project',
      displayName: 'Current session',
    });
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView,
    });
    await ensureWorkspaceExpanded('project');
    const item = await openSessionMenuItem(
      'Current session',
      'Add to Split View',
    );
    expect(item.getAttribute('data-disabled')).not.toBeNull();
    expect(item.title).not.toBe('');
    await act(async () => click(item));
    expect(onAddSessionToSplitView).not.toHaveBeenCalled();
  });

  it('disables adding a session that is already open in the split', async () => {
    active.sessions.push({
      sessionId: 'target',
      workspaceCwd: '/tmp/project',
      displayName: 'Target session',
    });
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView,
      splitSessionIds: ['target'],
    });
    await ensureWorkspaceExpanded('project');
    const item = await openSessionMenuItem(
      'Target session',
      'Add to Split View',
    );
    expect(item.getAttribute('data-disabled')).not.toBeNull();
    expect(item.title).toBe('This session is already open in Split View');
    await act(async () => click(item));
    expect(onAddSessionToSplitView).not.toHaveBeenCalled();
  });

  it('allows sessions from a trusted secondary workspace', async () => {
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary',
              workspaceCwd: cwd,
              displayName: 'Secondary',
            },
          ]
        : [],
    );
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({ canOpenSplitView: true, onAddSessionToSplitView });
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary', 'Add to Split View');
    expect(onAddSessionToSplitView).toHaveBeenCalledExactlyOnceWith(
      'secondary',
    );
  });

  it('does not offer secondary workspace channel sessions for split', async () => {
    enableChannelOrganization();
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-channel',
              workspaceCwd: cwd,
              displayName: 'Secondary channel',
              sourceType: 'channel',
            },
          ]
        : [],
    );
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView: vi.fn(),
    });
    await switchSessionSource('Channels');
    await expandWorkspace('other');
    const items = await openSessionMenuItems('Secondary channel');
    expect(items).toContain('Rename');
    expect(items).not.toContain('Add to Split View');
  });

  it('does not offer archived sessions for split', async () => {
    archived.sessions.push({
      sessionId: 'archived',
      workspaceCwd: '/tmp/project',
      displayName: 'Archived target',
    });
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView: vi.fn(),
    });
    await openArchiveSettings();
    expect(await openSessionMenuItems('Archived target')).not.toContain(
      'Add to Split View',
    );
  });

  it('does not expose split for an untrusted workspace', async () => {
    connection.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) =>
        entry.primary ? { ...entry, trusted: false } : entry,
      ),
    };
    workspace.capabilities = connection.capabilities;
    active.sessions.push({
      sessionId: 'untrusted',
      workspaceCwd: '/tmp/project',
      displayName: 'Untrusted target',
    });
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView: vi.fn(),
      sessionActions: { items: ['split'] },
    });
    await ensureWorkspaceExpanded('project');
    expect(container.textContent).toContain('Untrusted target');
    expect(sessionAction('Untrusted target')).toBeUndefined();
  });
});

describe('WebShellSidebar delayed session group menu', () => {
  async function prepareDelayedGroupMenu(): Promise<{
    resolveGroups: (catalog: DaemonSessionGroupCatalog) => void;
    trigger: HTMLButtonElement;
  }> {
    const organizationCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizationCapabilities;
    workspace.capabilities = organizationCapabilities;
    active.sessions.push({
      sessionId: 'delayed-group-session',
      workspaceCwd: '/tmp/project',
      displayName: 'Delayed group session',
    });
    renderSidebar({ sessionActions: { items: ['group'] } });
    await ensureWorkspaceExpanded('project');

    let resolveGroups!: (catalog: DaemonSessionGroupCatalog) => void;
    workspaceActions.listSessionGroups.mockReset();
    workspaceActions.listSessionGroups.mockReturnValue(
      new Promise<DaemonSessionGroupCatalog>((resolve) => {
        resolveGroups = resolve;
      }),
    );
    const item = await openSessionMenuItem('Delayed group session', 'Group');
    vi.spyOn(item, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.isConnected ? new DOMRect(100, 100, 80, 32) : new DOMRect();
    });
    const trigger = sessionAction('Delayed group session');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(item);
      await Promise.resolve();
    });
    // Let Radix finish closing and removing the parent dropdown item.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(item.isConnected).toBe(false);
    return { resolveGroups, trigger: trigger! };
  }

  async function prepareTwoDelayedGroupMenus() {
    const organizationCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizationCapabilities;
    workspace.capabilities = organizationCapabilities;
    active.sessions.push(
      {
        sessionId: 'delayed-a',
        workspaceCwd: '/tmp/project',
        displayName: 'Delayed A',
      },
      {
        sessionId: 'delayed-b',
        workspaceCwd: '/tmp/project',
        displayName: 'Delayed B',
      },
    );
    const onError = vi.fn();
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: [],
    });
    renderSidebar({ onError, sessionActions: { items: ['group'] } });
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    onError.mockClear();

    const requests: Array<{
      resolve: (catalog: DaemonSessionGroupCatalog) => void;
      reject: (reason: Error) => void;
    }> = [];
    workspaceActions.listSessionGroups.mockReset();
    workspaceActions.listSessionGroups.mockImplementation(
      () =>
        new Promise<DaemonSessionGroupCatalog>((resolve, reject) => {
          requests.push({ resolve, reject });
        }),
    );
    const open = async (label: string) => {
      await selectSessionMenuItem(label, 'Group');
      expect(requests).toHaveLength(1);
      return requests.shift()!;
    };
    return { onError, open };
  }

  it('opens at the saved anchor after the parent item unmounts', async () => {
    const { resolveGroups, trigger } = await prepareDelayedGroupMenu();
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(100, 100, 80, 32),
    );

    await act(async () => {
      resolveGroups({ groups: [], colorOptions: ['red'] });
      await Promise.resolve();
    });

    const menu = document.querySelector<HTMLElement>(
      '[data-web-shell-session-group-menu]',
    );
    expect(menu).not.toBeNull();
    expect(menu?.style.top).toBe('100px');
    expect(menu?.textContent).toContain('Red');
  });

  it('re-measures a connected More trigger after a slow catalog resolves', async () => {
    const { resolveGroups, trigger } = await prepareDelayedGroupMenu();
    const triggerRect = vi
      .spyOn(trigger, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(100, 100, 80, 32));
    // Simulate the surviving row moving while the directory is in flight.
    triggerRect.mockReturnValue(new DOMRect(100, 220, 80, 32));

    await act(async () => {
      resolveGroups({ groups: [], colorOptions: ['red'] });
      await Promise.resolve();
    });

    const menu = document.querySelector<HTMLElement>(
      '[data-web-shell-session-group-menu]',
    );
    expect(menu).not.toBeNull();
    expect(menu?.style.top).toBe('220px');
  });

  it('ignores an older catalog response after a newer picker opens', async () => {
    const { open } = await prepareTwoDelayedGroupMenus();
    const requestA = await open('Delayed A');
    const requestB = await open('Delayed B');

    await act(async () => {
      requestB.resolve({
        groups: [{ id: 'b-group', name: 'B group', color: 'blue' }],
        colorOptions: ['blue'],
      });
      await Promise.resolve();
    });
    let menu = document.querySelector<HTMLElement>(
      '[data-web-shell-session-group-menu]',
    );
    expect(menu?.textContent).toContain('B group');

    await act(async () => {
      requestA.resolve({
        groups: [{ id: 'a-group', name: 'A group', color: 'red' }],
        colorOptions: ['red'],
      });
      await Promise.resolve();
    });
    menu = document.querySelector<HTMLElement>(
      '[data-web-shell-session-group-menu]',
    );
    expect(menu?.textContent).toContain('B group');
    expect(menu?.textContent ?? '').not.toContain('A group');

    const bGroup = Array.from(
      menu?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [],
    ).find((button) => button.textContent?.includes('B group'));
    expect(bGroup).toBeDefined();
    updateSessionOrganization.mockClear();
    await act(async () => {
      click(bGroup!);
      await updateSessionOrganization.mock.results.at(-1)?.value;
    });
    expect(updateSessionOrganization).toHaveBeenCalledExactlyOnceWith(
      'delayed-b',
      { groupId: 'b-group', color: null },
    );
  });

  it('suppresses an older desktop rejection while the newer picker is pending', async () => {
    const { onError, open } = await prepareTwoDelayedGroupMenus();
    const requestA = await open('Delayed A');
    const requestB = await open('Delayed B');

    await act(async () => {
      requestA.reject(new Error('older desktop failure'));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-session-group-menu]'),
    ).toBeNull();

    await act(async () => {
      requestB.resolve({
        groups: [{ id: 'b-group', name: 'B group', color: 'blue' }],
        colorOptions: ['blue'],
      });
      await Promise.resolve();
    });
    const menu = document.querySelector<HTMLElement>(
      '[data-web-shell-session-group-menu]',
    );
    expect(menu?.textContent).toContain('B group');
    expect(menu?.textContent ?? '').not.toContain('A group');

    const bGroup = Array.from(
      menu?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [],
    ).find((button) => button.textContent?.includes('B group'));
    updateSessionOrganization.mockClear();
    await act(async () => {
      click(bGroup!);
      await updateSessionOrganization.mock.results.at(-1)?.value;
    });
    expect(updateSessionOrganization).toHaveBeenCalledExactlyOnceWith(
      'delayed-b',
      { groupId: 'b-group', color: null },
    );
  });

  it('does not resurrect an older picker after the newest request rejects', async () => {
    const { onError, open } = await prepareTwoDelayedGroupMenus();
    const requestA = await open('Delayed A');
    const requestB = await open('Delayed B');
    const latestFailure = new Error('latest desktop failure');

    await act(async () => {
      requestB.reject(latestFailure);
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      latestFailure,
      'Failed to load session groups',
    );
    expect(
      document.querySelector('[data-web-shell-session-group-menu]'),
    ).toBeNull();

    await act(async () => {
      requestA.resolve({
        groups: [{ id: 'a-group', name: 'A group', color: 'red' }],
        colorOptions: ['red'],
      });
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-web-shell-session-group-menu]'),
    ).toBeNull();
  });

  it('does not open a stale picker after the session row disappears', async () => {
    const { resolveGroups, trigger } = await prepareDelayedGroupMenu();
    // Simulate the row lifecycle boundary directly instead of relying on a
    // catalog mock's retained render snapshot.
    trigger.closest<HTMLElement>('[class*="sessionRow"]')?.remove();
    expect(trigger.isConnected).toBe(false);

    await act(async () => {
      resolveGroups({ groups: [], colorOptions: ['red'] });
      await Promise.resolve();
    });

    expect(
      document.querySelector('[data-web-shell-session-group-menu]'),
    ).toBeNull();
  });
});
