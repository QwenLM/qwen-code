// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  active,
  pinned,
  archived,
  useSessionCatalogQueries,
  loadSession,
} = mocks;
const exportStandaloneSession = vi.fn();
Object.assign(workspace.client, { exportStandaloneSession });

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
    refreshQueries: mocks.refreshSessionCatalogQueries,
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

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'session_organization',
    'workspace_session_metadata',
    'workspace_qualified_rest_core',
    'standalone_sessions_v1',
  ],
};

let root: Root;
let container: HTMLDivElement;
const loadStandaloneSession = vi.fn();

function renderSidebar(
  sessionActions?: React.ComponentProps<
    typeof WebShellSidebar
  >['sessionActions'],
): void {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onNewSession={() => false}
          onLoadSession={loadSession}
          onLoadStandaloneSession={loadStandaloneSession}
          onStandaloneNotice={() => {}}
          onError={() => {}}
          sessionActions={sessionActions}
        />
      </I18nProvider>,
    );
  });
}

function rowsNamed(name: string, scope: ParentNode = container): HTMLElement[] {
  return Array.from(scope.querySelectorAll('[data-web-shell-session-title]'))
    .filter((title) => title.textContent === name)
    .map((title) => title.closest<HTMLElement>('[role="button"]')!);
}

function recentSection(): HTMLElement {
  return container.querySelector<HTMLElement>(
    '[data-testid="recent-sessions"]',
  )!;
}

/** The session's row outside the Recent list, which repeats sessions. */
function onlyRow(name: string): HTMLElement {
  const rows = rowsNamed(name).filter((row) => !recentSection().contains(row));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function pressF2(
  target: HTMLElement,
  init: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F2', bubbles: true, ...init }),
    );
    await Promise.resolve();
  });
  await flushSidebar();
}

function renameInputs(): HTMLInputElement[] {
  return Array.from(
    container.querySelectorAll<HTMLInputElement>('input[aria-label^="Rename"]'),
  );
}

function dialog(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('[role="dialog"]');
}

function standaloneSession(sessionId: string, displayName: string) {
  return {
    sessionId,
    displayName,
    workspaceCwd: `/private/standalone/${sessionId}`,
    context: { kind: 'standalone' },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;
  active.sessions = [makeSession('s1'), makeSession('s2')];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  useSessionCatalogQueries.mockReset().mockReturnValue([]);
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.listStandaloneSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  exportStandaloneSession.mockReset();
  loadSession.mockReset();
  loadStandaloneSession.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

describe('WebShellSidebar F2 rename on workspace rows', () => {
  it.each([
    { label: 'by default', sessionActions: undefined },
    {
      label: 'when rename is an inline action',
      sessionActions: { inlineItems: ['rename'] as const },
    },
  ])(
    'opens the inline editor without loading the session $label',
    async ({ sessionActions }) => {
      renderSidebar(sessionActions);
      await flushSidebar();
      await pressF2(onlyRow('Session s2'));

      expect(
        renameInputs().map((input) => input.getAttribute('aria-label')),
      ).toEqual(['Rename: Session s2']);
      expect(loadSession).not.toHaveBeenCalled();
    },
  );

  it.each(['ctrlKey', 'metaKey', 'altKey'] as const)(
    'ignores F2 with %s held',
    async (modifier) => {
      renderSidebar();
      await flushSidebar();
      await pressF2(onlyRow('Session s2'), { [modifier]: true });
      expect(renameInputs()).toHaveLength(0);
    },
  );

  it('ignores F2 pressed on an element inside the row', async () => {
    renderSidebar();
    await flushSidebar();
    await pressF2(
      onlyRow('Session s2').querySelector<HTMLElement>(
        '[data-web-shell-session-title]',
      )!,
    );
    expect(renameInputs()).toHaveLength(0);
  });

  it('ignores F2 when rename is not in the items', async () => {
    renderSidebar({ items: ['details'] });
    await flushSidebar();
    await pressF2(onlyRow('Session s2'));
    expect(renameInputs()).toHaveLength(0);
  });

  it('opens one editor, on the Pinned copy, when pressed on the group copy', async () => {
    mocks.workspaceActions.listSessionGroups.mockResolvedValueOnce({
      groups: [
        {
          id: 'design-group',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['blue'],
    });
    const member = makeSession('s1', {
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    active.sessions = [member];
    active.data = active.sessions;
    pinned.sessions = [member];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();

    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    )!;
    await pressF2(rowsNamed('Session s1', group)[0]!);

    expect(renameInputs()).toHaveLength(1);
    expect(group.contains(renameInputs()[0]!)).toBe(false);
    expect(document.activeElement).toBe(renameInputs()[0]);
  });

  it('ignores F2 on a Recent row, whose session is renamable elsewhere', async () => {
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [active.sessions[0]],
    });
    renderSidebar();
    await flushSidebar();
    await pressF2(rowsNamed('Session s1', recentSection())[0]!);
    expect(renameInputs()).toHaveLength(0);
    expect(dialog()).toBeNull();

    await pressF2(onlyRow('Session s1'));
    expect(renameInputs()).toHaveLength(1);
  });
});

describe('WebShellSidebar F2 rename on standalone rows', () => {
  beforeEach(() => {
    active.sessions = [];
    active.data = active.sessions;
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        standaloneSession('a', 'Standalone A'),
        standaloneSession('b', 'Standalone B'),
      ],
    });
  });

  it('opens the rename dialog without loading the session', async () => {
    renderSidebar();
    await flushSidebar();
    await pressF2(onlyRow('Standalone A'));
    expect(dialog()?.getAttribute('aria-label')).toBe('Rename');
    expect(loadStandaloneSession).not.toHaveBeenCalled();
  });

  it('ignores F2 when rename is not in the items', async () => {
    renderSidebar({ items: ['details'] });
    await flushSidebar();
    await pressF2(onlyRow('Standalone A'));
    expect(dialog()).toBeNull();
  });

  it.each(['Standalone A', 'Standalone B'])(
    'ignores F2 on %s while an export of Standalone A is in flight',
    async (name) => {
      exportStandaloneSession.mockImplementation(() => new Promise(() => {}));
      renderSidebar({
        items: ['rename', 'export'],
        inlineItems: ['rename', 'export'],
      });
      await flushSidebar();
      await act(async () => {
        click(
          onlyRow('Standalone A').querySelector<HTMLButtonElement>(
            'button[aria-label="Export conversation record"]',
          )!,
        );
        await Promise.resolve();
      });
      expect(exportStandaloneSession).toHaveBeenCalledOnce();
      expect(
        onlyRow(name).querySelector<HTMLButtonElement>(
          'button[aria-label="Rename"]',
        )!.disabled,
      ).toBe(true);

      await pressF2(onlyRow(name));
      expect(dialog()).toBeNull();
    },
  );
});
