/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import {
  MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS,
  type ManagedSidebarSnapshot,
} from '../managed/managed-sidebar-bridge';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';
import { createJavaManagedAgentProvider } from '../managed/java-managed-agent-provider';
import { ManagedSessionsPage } from '../managed/ManagedSessionsPage';

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
  connection: {
    capabilities: {
      features: ['session_source_metadata', 'session_organization'],
    },
  },
});

const sessionCatalogController = {
  refreshQueries: mocks.refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

vi.mock('../managed/WorkspaceBindingCreator', () => ({
  WorkspaceBindingCreator: () => <input data-draft />,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('WebShellSidebar Channels search Managed isolation', () => {
  let root: Root;
  let container: HTMLDivElement;
  let navSlot: HTMLElement;

  beforeEach(() => {
    mocks.connection.capabilities = {
      features: ['session_source_metadata', 'session_organization'],
    };
    mocks.workspace.workspace = {
      cwd: '/local/primary',
      displayName: 'Local Primary',
    };
    mocks.workspace.workspaces = [
      { cwd: '/local/primary', displayName: 'Local Primary' },
      { cwd: '/local/other', displayName: 'Other Local' },
    ];
    container = document.createElement('div');
    navSlot = document.createElement('aside');
    document.body.append(container, navSlot);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    navSlot.remove();
    vi.useRealTimers();
  });

  const flush = async () => {
    await flushSidebar();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const openSearchDialog = async () => {
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(trigger).not.toBeNull();
    act(() => click(trigger!));
    await flush();
  };

  const typeInSearch = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input!, value);
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
  };

  const clickScope = async (label: 'All workspaces' | 'Current workspace') => {
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ].find((candidate) => candidate.textContent === label);
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
    });
    await flush();
  };

  function SidebarManagedHarness({
    provider,
    activePage,
  }: {
    provider: ManagedAgentProvider;
    activePage: 'home' | 'channels';
  }) {
    const [query, setQuery] = React.useState('');
    const [snapshot, setSnapshot] = React.useState<ManagedSidebarSnapshot>();
    return (
      <I18nProvider language="en">
        <ManagedSessionsPage
          managedAgentProvider={provider}
          navigationTarget={navSlot}
          navigationActive={false}
          navigationSearch={query}
          interactive={false}
          onSelectSession={vi.fn()}
          onSidebarSnapshotChange={setSnapshot}
        />
        <WebShellSidebar
          layout="rail"
          activePage={activePage}
          primaryNav={{ items: ['home', 'channels'] }}
          showSessionSourceSwitch
          currentSessionActive
          managedWorkspaces={<div data-managed-workspaces />}
          managedSidebarSnapshot={snapshot}
          archivedSessionsTarget={null}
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
          onLoadSession={mocks.loadSession}
          onError={() => {}}
          onSearchQueryChange={setQuery}
          workspaces={[
            { cwd: '/local/primary', displayName: 'Local Primary' },
            { cwd: '/local/other', displayName: 'Other Local' },
          ]}
        />
      </I18nProvider>
    );
  }

  it('keeps Daemon-only Channels searches out of Managed while Home All-workspaces still searches Managed', async () => {
    vi.useFakeTimers();

    const searchRequests: Array<Record<string, unknown>> = [];
    const titleListRequests: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input.toString(),
        );
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (url.pathname.endsWith('/sessions/search')) {
          searchRequests.push(body);
          return jsonResponse({ data: [], truncated: false });
        }
        if (url.pathname.endsWith('/sessions/query')) {
          if (body.titleQuery) titleListRequests.push(body);
          return jsonResponse({ data: [], hasMore: false });
        }
        if (url.pathname.endsWith('/workspaces/query')) {
          return jsonResponse({
            data: [{ workspaceId: 'ws-cloud', displayName: 'Cloud' }],
          });
        }
        return jsonResponse({ data: [] });
      },
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });

    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="channels" />,
      );
    });
    await flush();

    // Channels search: selecting Current workspace and typing sends zero Managed requests.
    await openSearchDialog();
    await clickScope('Current workspace');
    await typeInSearch('only-daemon-21418-channels');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();
    expect(searchRequests).toHaveLength(0);
    expect(titleListRequests).toHaveLength(0);

    // Even under All workspaces in Channels, Managed never renders and must receive zero queries.
    await clickScope('All workspaces');
    await typeInSearch('only-daemon-21418-channels-all');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();
    expect(searchRequests).toHaveLength(0);
    expect(titleListRequests).toHaveLength(0);

    // Close and switch to Home: positive control confirms All workspaces reaches Managed,
    // while Current workspace (Daemon active) stays suppressed.
    await act(async () => {
      document
        .querySelector<HTMLInputElement>('[role="dialog"] input')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await flush();

    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="home" />,
      );
    });
    await flush();

    await openSearchDialog();
    await clickScope('Current workspace');
    await typeInSearch('only-daemon-21418-home');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();
    expect(searchRequests).toHaveLength(0);

    await clickScope('All workspaces');
    await flush();
    expect(searchRequests).toHaveLength(1);
    expect(searchRequests[0]).toMatchObject({
      query: 'only-daemon-21418-home',
    });
  });

  it('clears an in-progress Home Managed search when transitioning into Channels', async () => {
    vi.useFakeTimers();

    const searchRequests: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input.toString(),
        );
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (url.pathname.endsWith('/sessions/search')) {
          searchRequests.push(body);
          return jsonResponse({ data: [], truncated: false });
        }
        return jsonResponse({ data: [], hasMore: false });
      },
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });

    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="home" />,
      );
    });
    await flush();

    await openSearchDialog();
    await typeInSearch('home-in-progress-query');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // Transition into Channels before the 300ms debounce fires.
    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="channels" />,
      );
    });
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();

    expect(searchRequests).toHaveLength(0);
  });

  it('also keeps Channels searches out of a searchSessions-only Managed provider without titleSearch', async () => {
    vi.useFakeTimers();

    const searchSessions = vi
      .fn()
      .mockResolvedValue({ hits: [], truncated: false });
    const searchOnlyProvider = {
      agentId: 'qwen-code',
      storageKey: 'http://search-only.test',
      titleSearch: false,
      contentSearch: true,
      listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
      searchSessions,
      getSession: vi.fn(),
      createSession: vi.fn(),
      streamSession: vi.fn(),
    } as unknown as ManagedAgentProvider;

    await act(async () => {
      root.render(
        <SidebarManagedHarness
          provider={searchOnlyProvider}
          activePage="channels"
        />,
      );
    });
    await flush();

    await openSearchDialog();
    await typeInSearch('search-only-channel-term');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();

    expect(searchSessions).not.toHaveBeenCalled();
  });

  it('closes the search dialog when crossing the Home/Channels boundary so visible input and Managed query stay in sync', async () => {
    vi.useFakeTimers();

    const searchRequests: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input.toString(),
        );
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (url.pathname.endsWith('/sessions/search')) {
          searchRequests.push(body);
          return jsonResponse({
            data: [
              {
                session: {
                  sessionId: 'ms-weekly-triage',
                  title: 'Weekly triage',
                  agentId: 'qwen-code',
                  status: 'active',
                  createdAt: 4_000,
                  updatedAt: 5_000,
                  lastSequence: 2,
                  workspace: {
                    workspaceId: 'ws-cloud',
                    cwdRelative: '.',
                    contextRevision: 1,
                    state: 'ready',
                  },
                  capabilities: {
                    actions: false,
                    artifacts: false,
                    tasks: false,
                    workspaceTurns: true,
                  },
                },
                match: {
                  field: 'content',
                  snippet: '…tracked remote-marker across workers…',
                  matchStart: 9,
                  matchEnd: 22,
                  role: 'assistant',
                },
              },
            ],
            truncated: false,
          });
        }
        if (url.pathname.endsWith('/workspaces/query')) {
          return jsonResponse({
            data: [{ workspaceId: 'ws-cloud', displayName: 'Cloud' }],
          });
        }
        return jsonResponse({ data: [], hasMore: false });
      },
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchMock as typeof fetch,
    });

    // Home -> All workspaces -> remote-marker shows the body-only Managed hit.
    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="home" />,
      );
    });
    await flush();

    await openSearchDialog();
    await typeInSearch('remote-marker');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS);
    });
    await flush();

    expect(searchRequests).toHaveLength(1);
    const initialHit = document.querySelector(
      '[data-managed-search-option="ms-weekly-triage"]',
    );
    expect(initialHit).not.toBeNull();
    expect(
      initialHit?.querySelector('[data-managed-search-snippet] mark')
        ?.textContent,
    ).toBe('remote-marker');

    // Home -> Channels -> Home closes the dialog so visible input cannot desync from host query.
    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="channels" />,
      );
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="home" />,
      );
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Reopening in Home and searching again fetches cleanly and highlights the hit.
    await openSearchDialog();
    await typeInSearch('remote-marker');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS);
    });
    await flush();

    expect(searchRequests).toHaveLength(2);
    expect(
      document.querySelector('[data-managed-search-option="ms-weekly-triage"]'),
    ).not.toBeNull();

    // Channels -> Home closes the dialog and keeps text typed in Channels local.
    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="channels" />,
      );
    });
    await flush();
    await openSearchDialog();
    await typeInSearch('channels-only-draft');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();
    expect(searchRequests).toHaveLength(2);

    await act(async () => {
      root.render(
        <SidebarManagedHarness provider={provider} activePage="home" />,
      );
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS * 2,
      );
    });
    await flush();
    expect(searchRequests).toHaveLength(2);
  });
});
