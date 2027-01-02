// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  createDaemonSdkMock,
  createSessionCatalogHooksMock,
  setupWorkspaceRemovalSidebarSuite,
  archived,
  archiveSessionsData,
  capabilities,
  connection,
  deleteSessionsData,
  exportArchivedSession,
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

const {
  renderSidebar,
  click,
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

describe('WebShellSidebar pinned live session rows', () => {
  async function settle(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('renders a pinned session that is live in a trusted workspace once', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      displayName: 'Conversations',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd, options) => {
      if (cwd !== liveWorkspace.cwd) return [];
      const session = {
        sessionId: 'live-pinned',
        workspaceCwd: cwd,
        displayName: 'Live pinned',
        isPinned: true,
      };
      if (options?.group === 'pinned') return [session];
      if (options?.archiveState === 'active') return [session];
      return [];
    });

    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await settle();
    await expandWorkspace('Live');

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).filter((row) => row.textContent?.includes('Live pinned'));
    expect(rows).toHaveLength(1);

    const rename = inlineSessionAction('Live pinned', 'Rename');
    expect(rename?.disabled).toBe(false);
    await act(async () => {
      click(rename!);
      await Promise.resolve();
    });
    expect(
      container.querySelectorAll('form[class*="renameForm"]'),
    ).toHaveLength(1);
  });
});

describe('WebShellSidebar archived session export', () => {
  const exportResult = {
    content: '<p>exported</p>',
    filename: 'session.html',
    mimeType: 'text/html',
    format: 'html' as const,
  };

  beforeEach(() => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:session-export'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    exportArchivedSession.mockResolvedValue(exportResult);
  });

  it.each([
    {
      items: ['rename', 'export', 'archive', 'delete'] as const,
      exportCapability: true,
      labels: ['Export conversation record', 'More actions', 'Restore'],
    },
    {
      items: ['rename', 'export', 'archive', 'delete'] as const,
      exportCapability: false,
      labels: ['More actions', 'Restore'],
    },
    {
      items: ['export', 'archive'] as const,
      exportCapability: true,
      labels: ['Export conversation record', 'Restore'],
    },
    {
      items: ['export'] as const,
      exportCapability: true,
      labels: ['Export conversation record'],
    },
    { items: [] as const, exportCapability: true, labels: [] },
  ])(
    'renders archived actions $labels cleanly in archivedCardActions',
    async ({ items, exportCapability, labels }) => {
      connection.capabilities = {
        ...capabilities,
        features: [
          ...capabilities.features,
          ...(exportCapability ? ['workspace_archived_session_export'] : []),
        ],
      };
      archived.sessions.push({
        sessionId: 'inline-archive',
        displayName: 'Inline archive',
        workspaceCwd: '/tmp/project',
        isArchived: true,
      });
      renderSidebar({ sessionActions: { items, inlineItems: [] } });
      await openArchiveSettings();
      const row = Array.from(
        container.querySelectorAll<HTMLElement>('[class*="archivedRow"]'),
      ).find((element) => element.textContent?.includes('Inline archive'))!;
      expect(
        Array.from(row.querySelectorAll('button')).map((button) =>
          button.getAttribute('aria-label'),
        ),
      ).toEqual(labels);
      for (const button of row.querySelectorAll('button')) {
        expect(button.title).toBe(button.getAttribute('aria-label'));
      }
      if (labels.length > 0) {
        expect(
          row.querySelector('[class*="archivedCardActions"]'),
        ).not.toBeNull();
      } else {
        expect(row.querySelector('[class*="archivedCardActions"]')).toBeNull();
      }
      if (labels.includes('More actions')) {
        expect(await openSessionMenuItems('Inline archive')).toEqual([
          'Rename',
          'Delete',
        ]);
      }
    },
  );

  it('hides export without the archived export capability', async () => {
    archived.sessions.push({
      sessionId: 'archived-primary',
      displayName: 'Archived primary',
      workspaceCwd: '/tmp/project',
      isArchived: true,
    });
    renderSidebar();
    await openArchiveSettings();

    expect(
      inlineSessionAction('Archived primary', 'Export conversation record'),
    ).toBeUndefined();

    const trigger = sessionAction('Archived primary');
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

  it('hides export for an untrusted archived workspace', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_archived_session_export'],
    };
    archived.sessions.push({
      sessionId: 'archived-untrusted',
      displayName: 'Archived untrusted',
      workspaceCwd: '/tmp/danger',
      isArchived: true,
    });
    renderSidebar();
    await openArchiveSettings();

    expect(sessionAction('Archived untrusted')).toBeUndefined();
    expect(
      inlineSessionAction('Archived untrusted', 'Export conversation record'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Archived untrusted', 'Restore'),
    ).toBeUndefined();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(unarchiveSessionsData).not.toHaveBeenCalled();
  });

  it('keeps an untrusted primary archived row action-free', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_export',
        'workspace_archived_session_export',
      ],
      workspaces: capabilities.workspaces.map((entry) =>
        entry.primary ? { ...entry, trusted: false } : entry,
      ),
    };
    workspace.capabilities = connection.capabilities;
    archived.sessions.push({
      sessionId: 'untrusted-primary-archived',
      workspaceCwd: '/tmp/project',
      displayName: 'Untrusted primary archived',
      isArchived: true,
    });
    archived.deleteSession.mockClear();
    archived.unarchiveSession.mockClear();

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
      },
    });
    await openArchiveSettings();

    expect(sessionAction('Untrusted primary archived')).toBeUndefined();
    expect(
      inlineSessionAction(
        'Untrusted primary archived',
        'Export conversation record',
      ),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary archived', 'Restore'),
    ).toBeUndefined();
    expect(archived.unarchiveSession).not.toHaveBeenCalled();
    expect(archived.deleteSession).not.toHaveBeenCalled();
    expect(exportArchivedSession).not.toHaveBeenCalled();
  });

  it('exports equal-id archived rows through their owning workspaces', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_archived_session_export'],
    };
    archived.sessions.push({
      sessionId: 'same-session',
      displayName: 'Primary archive',
      isArchived: true,
    });
    let releasePrimary!: (value: typeof exportResult) => void;
    const primaryExport = vi.fn(
      () =>
        new Promise<typeof exportResult>((resolve) => {
          releasePrimary = resolve;
        }),
    );
    const secondaryExport = vi.fn().mockResolvedValue(exportResult);
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: async (options?: { archiveState?: string }) =>
        cwd === '/tmp/other' && options?.archiveState === 'archived'
          ? [
              {
                sessionId: 'same-session',
                displayName: 'Secondary archive',
                workspaceCwd: cwd,
                isArchived: true,
              },
            ]
          : [],
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      exportArchivedSession:
        cwd === '/tmp/project' ? primaryExport : secondaryExport,
    }));
    renderSidebar();
    await openArchiveSettings();

    expect(sessionAction('Primary archive')).toBeDefined();
    expect(sessionAction('Secondary archive')).toBeDefined();
    try {
      await act(async () => {
        click(
          inlineSessionAction('Primary archive', 'Export conversation record')!,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        inlineSessionAction('Primary archive', 'Export conversation record')
          ?.disabled,
      ).toBe(true);
      const secondaryItem = inlineSessionAction(
        'Secondary archive',
        'Export conversation record',
      );
      expect(secondaryItem?.disabled).toBe(false);
      await act(async () => {
        click(secondaryItem!);
        await Promise.resolve();
      });

      expect(secondaryExport).toHaveBeenCalledWith('same-session', {
        format: 'html',
      });
      await act(async () => {
        releasePrimary(exportResult);
        await Promise.resolve();
      });
    } finally {
      await act(async () => {
        releasePrimary?.(exportResult);
        await Promise.resolve();
      });
    }

    expect(primaryExport).toHaveBeenCalledWith('same-session', {
      format: 'html',
    });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    await vi.waitFor(
      () => {
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );
  });
});

describe('WebShellSidebar session toolbar archive action dedupe', () => {
  function enableOrganization(): void {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
  }

  // Sessions from a trusted secondary workspace resolve to the
  // "restricted" scope: read-only rows that may still show pin and
  // archive when the qualified REST core is enabled — the exact state
  // that used to render two archive actions.
  async function pinnedSecondaryCatalog(
    cwd: string,
    options?: { group?: string },
  ): Promise<DaemonSessionSummary[]> {
    return cwd === '/tmp/other' && options?.group === 'pinned'
      ? [
          {
            sessionId: 'pinned-secondary',
            workspaceCwd: cwd,
            displayName: 'Pinned secondary',
            isPinned: true,
          },
        ]
      : [];
  }

  function sessionRow(label: string): HTMLElement {
    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((candidate) => candidate.textContent?.includes(label));
    expect(row).toBeDefined();
    return row!;
  }

  function archiveButtonsInRow(label: string): HTMLButtonElement[] {
    return Array.from(
      sessionRow(label).querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Archive"]',
      ),
    );
  }

  async function settle(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function countArchiveMenuItemsInRow(label: string): Promise<number> {
    const trigger = sessionAction(label);
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    return Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).filter((item) => item.textContent?.includes('Archive')).length;
  }

  it('keeps one archive menu item when ownership changes', async () => {
    enableOrganization();
    useWorkspaceSessionCatalog(pinnedSecondaryCatalog);

    renderSidebar({ sessionActions: { inlineItems: ['pin'] } });
    await settle();
    expect(inlineSessionAction('Pinned secondary', 'Unpin')).toBeDefined();
    expect(archiveButtonsInRow('Pinned secondary')).toHaveLength(0);
    expect(
      sessionRow('Pinned secondary').querySelectorAll(
        '[class*="sessionActions"]',
      ),
    ).toHaveLength(1);
    expect(await countArchiveMenuItemsInRow('Pinned secondary')).toBe(1);
  });

  it('keeps archive when the read-only cluster is the sole owner', async () => {
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-only',
              workspaceCwd: cwd,
              displayName: 'Secondary only',
            },
          ]
        : [],
    );
    renderSidebar({
      sessionActions: { items: ['archive'] },
    });
    await expandWorkspace('other');
    expect(archiveButtonsInRow('Secondary only')).toHaveLength(0);
    expect(
      sessionRow('Secondary only').querySelectorAll(
        '[class*="sessionActions"]',
      ),
    ).toHaveLength(1);
    expect(await countArchiveMenuItemsInRow('Secondary only')).toBe(1);
  });

  it('keeps exactly one archive menu item by default', async () => {
    enableOrganization();
    useWorkspaceSessionCatalog(pinnedSecondaryCatalog);

    renderSidebar();
    await settle();

    expect(archiveButtonsInRow('Pinned secondary')).toHaveLength(0);
    expect(
      sessionRow('Pinned secondary').querySelectorAll(
        'button[aria-label="More actions"]',
      ),
    ).toHaveLength(1);
    expect(await countArchiveMenuItemsInRow('Pinned secondary')).toBe(1);
  });
});

describe('WebShellSidebar manage workspaces entry', () => {
  it('opens the Workspaces overview from the Projects header', async () => {
    const onOpenWorkspacesOverview = vi.fn();
    renderSidebar({ onOpenWorkspacesOverview });
    await act(async () => {
      await Promise.resolve();
    });
    const entry = container.querySelector<HTMLButtonElement>(
      '[data-testid="manage-workspaces"]',
    );
    expect(entry).not.toBeNull();
    expect(entry!.getAttribute('aria-label')).toBe('Manage workspaces…');
    expect(entry!.closest('[class*="projectsHeader"]')).not.toBeNull();
    await act(async () => {
      entry!.click();
    });
    expect(onOpenWorkspacesOverview).toHaveBeenCalledTimes(1);
  });

  it('renders the opt-in footer entry outside the default set and honours the locked gate', async () => {
    const onOpenWorkspacesOverview = vi.fn();
    // Not part of the default footer items.
    renderSidebar({ onOpenWorkspacesOverview });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="footer-workspaces-overview"]'),
    ).toBeNull();
    renderSidebar({
      onOpenWorkspacesOverview,
      footer: { items: ['settings', 'workspacesOverview', 'collapse'] },
    });
    await act(async () => {
      await Promise.resolve();
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="footer-workspaces-overview"]',
    );
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(onOpenWorkspacesOverview).toHaveBeenCalledTimes(1);
    // Opting into the footer item without wiring the handler must not
    // render a dead control.
    renderSidebar({
      footer: { items: ['settings', 'workspacesOverview', 'collapse'] },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="footer-workspaces-overview"]'),
    ).toBeNull();
    // A locked sidebar shows no workspaces-overview surface at all.
    renderSidebar({
      onOpenWorkspacesOverview,
      footer: { items: ['settings', 'workspacesOverview', 'collapse'] },
      lockedWorkspaceCwd: '/tmp/other',
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="footer-workspaces-overview"]'),
    ).toBeNull();
  });

  it('hides the entry when unwired or when the sidebar is locked to one workspace', async () => {
    renderSidebar({});
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="manage-workspaces"]'),
    ).toBeNull();
    renderSidebar({
      onOpenWorkspacesOverview: vi.fn(),
      lockedWorkspaceCwd: '/tmp/other',
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="manage-workspaces"]'),
    ).toBeNull();
  });
});
