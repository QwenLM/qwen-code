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
  type RenderSidebarOverrides,
  archived,
  archiveSessionsData,
  capabilities,
  connection,
  listStandaloneSessionsPage,
  unarchiveSessionsData,
  workspace,
} from '../../test/workspaceRemovalSidebarHarness';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => createDaemonSdkMock());
vi.mock('../../session-catalog/session-catalog-hooks', () =>
  createSessionCatalogHooksMock(),
);

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;
let archiveSettingsOpen = false;
let renderedSidebarProps: RenderSidebarOverrides;

const {
  renderSidebar,
  click,
  selectSidebarWorkspaceFilter,
  setInputValue,
  openArchiveSettings,
  openSessionSearch,
  inlineSessionAction,
  openSessionMenuItem,
} = setupWorkspaceRemovalSidebarSuite(
  { I18nProvider, WebShellSidebar },
  {
    setContainer: (value) => {
      container = value;
    },
    setArchivedSessionsTarget: (value) => {
      archivedSessionsTarget = value;
    },
    getArchiveSettingsOpen: () => archiveSettingsOpen,
    setArchiveSettingsOpen: (value) => {
      archiveSettingsOpen = value;
    },
    setRenderedSidebarProps: (value) => {
      renderedSidebarProps = value;
    },
  },
);

describe('WebShellSidebar standalone grouping', () => {
  it('hides standalone UI when the daemon does not advertise it', () => {
    const unsupportedCapabilities = {
      ...capabilities,
      features: ['workspace_qualified_rest_core'],
    };
    connection.capabilities = unsupportedCapabilities;
    workspace.capabilities = unsupportedCapabilities;

    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('Archived');
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
  });

  it('filters standalone sessions with the workspace display options', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-existing',
          displayName: 'Existing standalone conversation',
          context: { kind: 'standalone' },
        },
      ],
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-testid="standalone-active-group"]')
          ?.textContent,
      ).toContain('Existing standalone conversation'),
    );

    await selectSidebarWorkspaceFilter('other');
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    await selectSidebarWorkspaceFilter('No workspace');
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-testid="standalone-active-group"]')
          ?.textContent,
      ).toContain('Existing standalone conversation'),
    );
  });

  it('starts one standalone draft without refreshing the list from the group header', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-existing',
          displayName: 'Existing standalone conversation',
          context: { kind: 'standalone' },
        },
      ],
    });
    const onNewStandaloneSession = vi.fn(() => true);
    const onNewSession = vi.fn(() => false);
    renderSidebar({
      onNewStandaloneSession,
      onNewSession,
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const newSession = container.querySelector<HTMLButtonElement>(
      '[data-testid="standalone-active-group"] button[aria-label="New session"]',
    );
    expect(newSession).not.toBeNull();
    const readsBeforeDraft = listStandaloneSessionsPage.mock.calls.length;

    await act(async () => click(newSession!));

    expect(onNewStandaloneSession).toHaveBeenCalledOnce();
    expect(onNewSession).not.toHaveBeenCalled();
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(readsBeforeDraft);
  });

  it('keeps project lists mounted while Projects is collapsed', async () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:recent-sessions',
      'false',
    );
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await vi.waitFor(() =>
      expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1),
    );
    const projects = container.querySelector<HTMLButtonElement>(
      'button[class*="projectsHeaderToggle"]',
    )!;

    act(() => projects.click());
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    act(() => projects.click());

    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'refreshes recovered standalone membership with Recent sessions expanded=%s',
    async (recentExpanded) => {
      window.localStorage.setItem(
        'qwen.web-shell.sidebar.workspace-expanded:recent-sessions',
        String(recentExpanded),
      );
      const standaloneCapabilities = {
        ...capabilities,
        features: [...capabilities.features, 'standalone_sessions_v1'],
      };
      connection.capabilities = standaloneCapabilities;
      workspace.capabilities = standaloneCapabilities;
      let isArchived = true;
      listStandaloneSessionsPage.mockImplementation(
        async ({ archiveState }: { archiveState: string }) => ({
          sessions:
            archiveState === (isArchived ? 'archived' : 'active')
              ? [
                  {
                    sessionId: 'standalone-recovered',
                    workspaceCwd: '/private/standalone/standalone-recovered',
                    displayName: 'Recovered conversation',
                    sourceType: 'standalone',
                    context: { kind: 'standalone' },
                    updatedAt: '2026-08-31T00:00:00.000Z',
                    isArchived,
                  },
                ]
              : [],
        }),
      );
      const props = {
        onLoadStandaloneSession: vi.fn(),
        onStandaloneNotice: vi.fn(),
      };
      renderSidebar({ ...props, standaloneSessionsReloadToken: 0 });
      await openArchiveSettings();
      await vi.waitFor(() =>
        expect(
          container.querySelector('[data-testid="standalone-archived-group"]')
            ?.textContent,
        ).toContain('Recovered conversation'),
      );
      listStandaloneSessionsPage.mockClear();

      isArchived = false;
      renderSidebar({ ...props, standaloneSessionsReloadToken: 1 });

      await vi.waitFor(() => {
        expect(listStandaloneSessionsPage).toHaveBeenCalledWith({
          archiveState: 'archived',
          pageSize: 50,
        });
        expect(
          container.querySelector('[data-testid="standalone-active-group"]')
            ?.textContent,
        ).toContain('Recovered conversation');
        expect(
          container.querySelector('[data-testid="recent-sessions"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="standalone-archived-group"]')
            ?.textContent ?? '',
        ).not.toContain('Recovered conversation');
      });
      if (recentExpanded) {
        const group = container.querySelector(
          '[data-testid="standalone-active-group"]',
        )!;
        await act(async () =>
          click(
            group.querySelector<HTMLButtonElement>('button[aria-expanded]')!,
          ),
        );
        expect(group.textContent).not.toContain('Recovered conversation');
        expect(
          container.querySelector('[data-testid="recent-sessions"]')
            ?.textContent,
        ).toContain('Recovered conversation');
      }
    },
  );

  it('refreshes both standalone groups after archive and restore', async () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:recent-sessions',
      'false',
    );
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    const sessionId = 'standalone-moving';
    let isArchived = false;
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === (isArchived ? 'archived' : 'active')
            ? [
                {
                  sessionId,
                  workspaceCwd: `/private/standalone/${sessionId}`,
                  displayName: 'Moving conversation',
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                  isArchived,
                },
              ]
            : [],
      }),
    );
    archiveSessionsData.mockResolvedValue({
      archived: [sessionId],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    unarchiveSessionsData.mockResolvedValue({
      unarchived: [sessionId],
      alreadyActive: [],
      notFound: [],
      errors: [],
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await openArchiveSettings();
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Moving conversation'),
    );
    listStandaloneSessionsPage.mockClear();

    const archiveItem = await openSessionMenuItem(
      'Moving conversation',
      'Archive',
    );
    isArchived = true;
    await act(async () => {
      click(archiveItem);
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'active',
        ),
      ).toHaveLength(1);
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-testid="standalone-archived-group"]')
          ?.textContent,
      ).toContain('Moving conversation');
      expect(
        container.querySelector('[data-testid="standalone-active-group"]'),
      ).toBeNull();
    });

    listStandaloneSessionsPage.mockClear();
    const restoreItem = inlineSessionAction('Moving conversation', 'Restore');
    expect(restoreItem).toBeDefined();
    isArchived = false;
    await act(async () => {
      click(restoreItem!);
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'active',
        ),
      ).toHaveLength(1);
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-testid="standalone-active-group"]')
          ?.textContent,
      ).toContain('Moving conversation');
      expect(
        container.querySelector('[data-testid="standalone-archived-group"]'),
      ).toBeNull();
    });
  });

  it('renders standalone chats with the shared session row', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    connection.sessionId = 'standalone-active';
    connection.sessionContext = { kind: 'standalone' };
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-active',
          displayName: 'Standalone active chat',
          workspaceCwd: '/private/standalone/standalone-active',
          context: { kind: 'standalone' },
        },
      ],
    });

    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
      sessionActions: { items: ['details', 'archive'] },
    });

    let row: HTMLDivElement | undefined;
    await vi.waitFor(() => {
      row = Array.from(
        container.querySelectorAll<HTMLDivElement>(
          '[data-testid="standalone-active-group"] [role="button"]',
        ),
      ).find((entry) => entry.textContent?.includes('Standalone active chat'));
      expect(
        container.querySelector('[data-testid="recent-sessions"]'),
      ).toBeNull();
      expect(row).toBeDefined();
      expect(row!.tabIndex).toBe(0);
      expect(row!.getAttribute('aria-current')).toBe('page');
      expect(
        row!.querySelector('button[aria-label="More actions"]'),
      ).not.toBeNull();
    });
    await act(async () => {
      row?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 320));
    });
    const details = document.body.querySelector('[role="dialog"]');
    expect(details?.textContent).toContain('No workspace');
    expect(details?.textContent).not.toContain('/private/standalone');
  });

  it('keeps delete disabled on the current no-workspace row', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    connection.sessionId = 'standalone-current';
    connection.sessionContext = { kind: 'standalone' };
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === 'archived'
            ? []
            : [
                {
                  sessionId: 'standalone-current',
                  displayName: 'Current standalone chat',
                  context: { kind: 'standalone' },
                },
                {
                  sessionId: 'standalone-other',
                  displayName: 'Other standalone chat',
                  context: { kind: 'standalone' },
                },
              ],
      }),
    );

    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
      sessionActions: { items: ['delete'], inlineItems: ['delete'] },
    });
    await vi.waitFor(() => {
      expect(
        inlineSessionAction('Current standalone chat', 'Delete'),
      ).toBeDefined();
    });

    // The attached no-workspace session answers `session_busy`, so the row must
    // not offer a delete that can never succeed (#12619, option A): it stays
    // disabled, like on main, and says what unblocks it.
    const current = inlineSessionAction('Current standalone chat', 'Delete')!;
    expect(current.disabled).toBe(true);
    expect(current.title).toContain('Open another chat first');

    // The guard is about the attachment, not about standalone sessions: a
    // no-workspace row this tab is not attached to stays deletable.
    const other = inlineSessionAction('Other standalone chat', 'Delete');
    expect(other).toBeDefined();
    expect(other!.disabled).toBe(false);
  });

  it('puts No workspace beside Projects and hides it for a locked workspace', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-active',
          displayName: 'Standalone active chat',
          workspaceCwd: '/private/standalone/standalone-active',
          context: { kind: 'standalone' },
        },
      ],
    });
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = container.querySelector(
      '[data-testid="standalone-active-group"]',
    );
    expect(group).not.toBeNull();
    expect(group!.closest('[class*="workspaceList"]')).toBeNull();
    expect(group!.closest('[hidden]')).toBeNull();
    expect(
      container.querySelector('[data-testid="recent-sessions"]'),
    ).toBeNull();
    expect(listStandaloneSessionsPage).toHaveBeenCalledWith({
      archiveState: 'active',
      pageSize: 50,
    });

    listStandaloneSessionsPage.mockClear();
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
  });

  it('loads standalone archive inside the shared settings archive list', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === 'archived'
            ? [
                {
                  sessionId: 'standalone-archived',
                  displayName: 'Archived without workspace',
                  context: { kind: 'standalone' },
                  isArchived: true,
                },
              ]
            : [],
      }),
    );
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    await openArchiveSettings();
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Archived without workspace');
    });
    const group = container.querySelector(
      '[data-testid="standalone-archived-group"]',
    );
    expect(group).not.toBeNull();
    expect(group!.closest('[class*="archivedList"]')).not.toBeNull();
  });

  it('unmounts standalone archives on category exit and refreshes on re-entry', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === 'archived'
            ? [
                {
                  sessionId: 'standalone-archived',
                  displayName: 'Archived without workspace',
                  context: { kind: 'standalone' },
                  isArchived: true,
                },
              ]
            : [],
      }),
    );
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    await openArchiveSettings();
    await vi.waitFor(() =>
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(1),
    );
    archiveSettingsOpen = false;
    renderSidebar(renderedSidebarProps);
    expect(archivedSessionsTarget.textContent).toBe('');

    await openArchiveSettings();
    await vi.waitFor(() =>
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(2),
    );
  });

  it('shows settings archives independently of the sidebar search', async () => {
    archived.sessions.push({
      sessionId: 'archive-search-independent',
      displayName: 'Unrelated archived conversation',
      workspaceCwd: '/tmp/project',
      isArchived: true,
    } as DaemonSessionSummary);
    renderSidebar();
    const input = await openSessionSearch();
    act(() => setInputValue(input, 'does not match archive'));
    await act(async () => {
      click(
        document.querySelector<HTMLButtonElement>(
          '[role="dialog"] button[aria-label="close"]',
        )!,
      );
      await Promise.resolve();
    });

    await openArchiveSettings();
    expect(archivedSessionsTarget.textContent).toContain(
      'Unrelated archived conversation',
    );
    expect(container.querySelector('aside')?.textContent).not.toContain(
      'Unrelated archived conversation',
    );
  });

  it('groups archived rows under their workspace labels', async () => {
    const groupedCapabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) => ({
        ...entry,
        displayName:
          entry.id === 'primary'
            ? 'Primary label'
            : entry.id === 'secondary'
              ? 'Secondary label'
              : undefined,
      })),
    };
    connection.capabilities = groupedCapabilities;
    workspace.capabilities = groupedCapabilities;
    archived.sessions.push(
      {
        sessionId: 'primary-archive',
        displayName: 'Primary archived row',
        isArchived: true,
      },
      {
        sessionId: 'secondary-archive',
        displayName: 'Secondary archived row',
        workspaceCwd: '/tmp/other',
        isArchived: true,
      },
      {
        sessionId: 'unknown-archive',
        displayName: 'Unknown archived row',
        workspaceCwd: '/tmp/unregistered',
        isArchived: true,
      },
    );
    renderSidebar({ workspaces: groupedCapabilities.workspaces });

    await openArchiveSettings();
    const sections = Array.from(container.querySelectorAll('section'));
    const sectionFor = (label: string) =>
      sections.find((section) =>
        section.firstElementChild?.textContent?.includes(label),
      );
    expect(sectionFor('Primary label')?.textContent).toContain(
      'Primary archived row',
    );
    expect(sectionFor('Primary label')?.getAttribute('aria-label')).toBe(
      'Archived: Primary label',
    );
    expect(sectionFor('Secondary label')?.textContent).toContain(
      'Secondary archived row',
    );
    expect(sectionFor('unregistered')?.textContent).toContain(
      'Unknown archived row',
    );
  });

  it('keeps archived rows visible when the daemon omits its primary cwd', async () => {
    const capabilitiesWithoutWorkspace = {
      ...capabilities,
      workspaceCwd: undefined,
      workspaces: [],
    };
    connection.workspaceCwd = '';
    connection.capabilities = capabilitiesWithoutWorkspace;
    workspace.capabilities = capabilitiesWithoutWorkspace;
    archived.sessions.push({
      sessionId: 'archive-without-cwd',
      displayName: 'Archive without cwd',
      isArchived: true,
    });
    renderSidebar({ workspaces: [] });

    await openArchiveSettings();

    const projectGroup = container.querySelector(
      'section[aria-label="Archived: Workspace"]',
    );
    expect(projectGroup?.textContent).toContain('Archive without cwd');
  });

  it('retries a failed standalone archive load from the shared retry', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockRejectedValue(new Error('offline'));
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    await openArchiveSettings();
    const retry = await vi.waitFor(() => {
      const button = Array.from(container.querySelectorAll('button')).find(
        (entry) =>
          entry.textContent === 'Failed to load sessions. Click to retry.',
      );
      expect(button).toBeDefined();
      return button!;
    });
    listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
    const callsBeforeRetry = listStandaloneSessionsPage.mock.calls.length;

    await act(async () => retry.click());

    await vi.waitFor(() => {
      expect(listStandaloneSessionsPage.mock.calls.length).toBeGreaterThan(
        callsBeforeRetry,
      );
    });
  });
});
