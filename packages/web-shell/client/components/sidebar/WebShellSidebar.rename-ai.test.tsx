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
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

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

const { refreshWorkspace } = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace,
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

// Some local jsdom runs expose an opaque origin with no localStorage; the
// sidebar reads it for collapse/pin state. Provide a minimal in-memory Storage
// only when absent so the suite is self-contained (a no-op where jsdom already
// supplies one).
if (typeof window !== 'undefined' && !window.localStorage) {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}

const aiCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'workspace_session_metadata',
    'workspace_qualified_rest_core',
    'session_title_suggestion',
  ],
};
const noAiCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['workspace_session_metadata'],
};

let root: Root;
let container: HTMLDivElement;

function renderSidebar(): void {
  const sidebar = (
    <WebShellSidebar
      collapsed={false}
      onCollapsedChange={() => {}}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={() => {}}
      onOpenScheduledTasks={() => {}}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onLeaveCurrentStandaloneForDelete={async () => false}
      onNewSession={() => false}
      onLoadSession={loadSession}
      onError={() => {}}
      sessionActions={{ items: ['rename', 'delete', 'pin'] }}
    />
  );
  act(() => {
    root.render(<I18nProvider language="en">{sidebar}</I18nProvider>);
  });
}

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = aiCapabilities;
  workspace.capabilities = aiCapabilities;
  active.sessions = [makeSession('s1')];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
  workspace.client.updateSessionMetadata.mockClear();
  workspace.client.suggestSessionTitle.mockClear();
  workspace.client.suggestStandaloneSessionTitle.mockClear();
  workspace.client.workspaceByCwd.mockClear();
  refreshWorkspace.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

async function openRenameEditor(index = 0): Promise<void> {
  const trigger = Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    ),
  )[index];
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await flushSidebar();
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  expect(menu).not.toBeNull();
  const renameItem = Array.from(
    menu!.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === 'Rename');
  expect(renameItem).not.toBeUndefined();
  act(() => click(renameItem!));
  await flushSidebar();
}

function aiButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    'button[aria-label="Generate title with AI"]',
  );
}

describe('WebShellSidebar rename AI wiring', () => {
  it('renders the per-row AI title button when the capability is advertised', async () => {
    renderSidebar();
    await flushSidebar();
    await openRenameEditor();
    expect(aiButton()).not.toBeNull();
  });

  it('omits the button when only the selected workspace lacks the capability', async () => {
    workspace.capabilities = noAiCapabilities;
    renderSidebar();
    await flushSidebar();
    await openRenameEditor();
    expect(aiButton()).toBeNull();
  });

  it('uses only the selected workspace capability, not the connection envelope', async () => {
    connection.capabilities = noAiCapabilities;
    renderSidebar();
    await flushSidebar();
    await openRenameEditor();
    expect(aiButton()).not.toBeNull();
  });

  it('requests a title for the selected row, not a sibling session', async () => {
    active.sessions = [makeSession('s1'), makeSession('s2')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    await openRenameEditor(1);

    await act(async () => {
      aiButton()?.click();
    });

    expect(workspace.client.suggestSessionTitle).toHaveBeenCalledOnce();
    expect(workspace.client.suggestSessionTitle).toHaveBeenCalledWith('s2', {
      signal: expect.any(AbortSignal),
    });
    expect(document.querySelector('input')?.value).toBe('Suggested row title');
  });
});
