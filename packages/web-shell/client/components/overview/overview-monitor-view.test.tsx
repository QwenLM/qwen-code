// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonCapabilities,
  type DaemonSessionSummary,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';
import { OVERVIEW_VIEW_MODE_STORAGE_KEY } from './overview-view-mode';
import type { OverviewSideSessionHost } from './overview-side-session-types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

let mockContainerWidth = 1280;
const resizeCallbacks = new Set<() => void>();

class MockResizeObserver {
  private readonly callback: ResizeObserverCallback;
  private readonly listener: () => void;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    this.listener = () => {
      this.callback([], this as unknown as ResizeObserver);
    };
    resizeCallbacks.add(this.listener);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks.delete(this.listener);
  }
}

globalThis.ResizeObserver =
  MockResizeObserver as unknown as typeof ResizeObserver;

let connectionState: {
  sessionId?: string;
  clientId?: string;
  status?: 'connected' | 'disconnected' | 'connecting';
  capabilities?: DaemonCapabilities;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
};
let sessionsState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error?: Error;
};
let otherState: {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  notReadyCwds: string[];
};
let standaloneSessions: DaemonStandaloneSessionSummary[];

const sessionCatalogController = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
}));
const sessionsReload = vi.fn(async () => sessionsState.sessions);
const otherReload = vi.fn(async () => {});
const statusReload = vi.fn(async () => ({ full: { sessions: [] } }));
const standaloneListPage = vi.fn();

let workspaceActions: Record<string, ReturnType<typeof vi.fn>>;
let workspaceClient: Record<string, ReturnType<typeof vi.fn>>;

const NestedSessionCtx = React.createContext<{
  sessionId?: string;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
}>({});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    sessionId,
    workspaceCwd,
    sessionContext,
    children,
  }: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: DaemonProductSessionContext;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      NestedSessionCtx.Provider,
      { value: { sessionId, workspaceCwd, sessionContext } },
      children,
    ),
  useSession: () => {
    const nested = React.useContext(NestedSessionCtx);
    return {
      connection: {
        status: 'connected',
        sessionId: nested.sessionId,
        sessionArchived: false,
        workspaceCwd: nested.workspaceCwd,
        sessionContext: nested.sessionContext,
      },
    };
  },
  useConnection: () => connectionState,
  useActions: () => workspaceActions,
  useStatusReport: () => ({
    report: { full: { sessions: [] } },
    reload: statusReload,
  }),
  useWorkspace: () => ({
    client: workspaceClient,
    actions: workspaceActions,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
}));

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: vi.fn(),
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({
    sessionId,
    embedded,
  }: {
    sessionId?: string;
    embedded?: boolean;
  }) =>
    React.createElement(
      'div',
      {
        'data-testid': 'mock-side-chat-pane',
        'data-session-id': sessionId,
        'data-embedded': String(Boolean(embedded)),
      },
      `ChatPane:${sessionId}`,
    ),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    ...sessionsState,
    reload: sessionsReload,
  }),
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: otherState.sessions,
    loading: otherState.loading,
    queriedCwds: [],
    notReadyCwds: otherState.notReadyCwds,
    reload: otherReload,
  }),
}));

vi.mock('../../session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => new Map(),
}));

vi.mock(
  '../../session-catalog/session-catalog-hooks',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../session-catalog/session-catalog-hooks')
    >()),
    useSessionCatalogController: () => sessionCatalogController,
  }),
);

const { SessionOverviewPanel } = await import('../SessionOverviewPanel');

let container: HTMLDivElement;
let root: Root;

function makeSession(
  id: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/ws-primary',
    displayName: `Session ${id}`,
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...extra,
  };
}

function makeStandalone(
  id: string,
  extra: Partial<DaemonStandaloneSessionSummary> = {},
): DaemonStandaloneSessionSummary {
  return {
    ...makeSession(id, { workspaceCwd: '/internal/standalone' }),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    displayName: `Standalone ${id}`,
    ...extra,
  };
}

function click(element: Element): void {
  element.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true }),
  );
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function cardIds(): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-testid="live-monitor-card"]',
    ),
  ).map((el) => el.getAttribute('data-session-id') ?? '');
}

function viewSwitchButton(mode: 'list' | 'cards'): HTMLButtonElement {
  return container.querySelector(
    `[data-testid="overview-view-${mode}"]`,
  ) as HTMLButtonElement;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const defaultHost: OverviewSideSessionHost = {
  onError: vi.fn(),
  onSlashCommand: vi.fn(),
};

let rectSpy: ReturnType<typeof vi.spyOn>;

function makeManagedProvider(): ManagedAgentProvider {
  const sessions = [
    {
      sessionId: 'ms-1',
      title: 'Managed task',
      workspace: { workspaceId: 'ws-m1', cwdRelative: '.' },
      createdAt: 1_700_000_000_000,
      admittedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_020_000,
      phase: 'agent_running',
      lifecycleStatus: 'active',
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: {
        canSend: false,
        canCancel: true,
        actions: true,
        tasks: true,
      },
    },
  ];
  return {
    storageKey: 'overview-monitor-view-test',
    canCancel: true,
    listSessions: vi.fn(async () => ({ sessions })),
    workspaceBinding: {
      agentId: 'qwen-code',
      list: vi.fn(async () => ({
        data: [
          {
            workspaceId: 'ws-m1',
            displayName: 'qwen-code',
            state: 'active',
            canCreateSession: true,
          },
        ],
        supported: true,
        canImportLocalDirectory: true,
      })),
      get: vi.fn(),
      createEmpty: vi.fn(),
    },
    actions: { listPending: vi.fn(async () => []), respond: vi.fn() },
    tasks: {
      list: vi.fn(async () => ({ data: [], hasMore: false })),
      get: vi.fn(),
      listEvents: vi.fn(),
    },
    sessionWorktrees: {
      list: vi.fn(async () => ({ data: [] })),
      options: vi.fn(async () => ({
        supported: true,
        currentBranch: 'main',
        baseCommit: 'abc',
        branches: ['main'],
      })),
      inspect: vi.fn(),
      cleanup: vi.fn(),
    },
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    subscribeEvents: vi.fn(),
  } as unknown as ManagedAgentProvider;
}

function renderPanel(options?: {
  language?: WebShellLanguage;
  sideSessionHost?: OverviewSideSessionHost | null;
  managedFleet?: React.ComponentProps<
    typeof SessionOverviewPanel
  >['managedFleet'];
}) {
  const onOpenSession = vi.fn();
  const onOpenSplit = vi.fn();
  const host =
    options?.sideSessionHost === null
      ? undefined
      : (options?.sideSessionHost ?? defaultHost);
  act(() => {
    root.render(
      <I18nProvider language={options?.language ?? 'en'}>
        <WebShellPortalRootContext.Provider value={null}>
          <SessionOverviewPanel
            onOpenSession={onOpenSession}
            onOpenSplit={onOpenSplit}
            includeOtherWorkspaces
            manageLiveState={false}
            sideSessionHost={host}
            managedFleet={options?.managedFleet}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { onOpenSession, onOpenSplit };
}

beforeEach(() => {
  window.localStorage.clear();
  mockContainerWidth = 1280;
  window.innerWidth = 1024;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-web-shell-overview-split')) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: mockContainerWidth,
          bottom: 800,
          width: mockContainerWidth,
          height: 800,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 600,
        bottom: 40,
        width: 600,
        height: 40,
        toJSON: () => ({}),
      } as DOMRect;
    });

  connectionState = {
    sessionId: 's-current',
    clientId: 'cli-1',
    status: 'connected',
    workspaceCwd: '/ws-primary',
    capabilities: {
      features: [
        'session_archive',
        'workspace_session_metadata',
        'session_worktree_restore_v1',
        'workspace_session_live_state',
        STANDALONE_SESSIONS_CAPABILITY,
      ],
      workspaceCwd: '/ws-primary',
      workspaces: [
        {
          cwd: '/ws-primary',
          displayName: 'Primary',
          primary: true,
          trusted: true,
        },
        {
          cwd: '/ws-secondary',
          displayName: 'Secondary',
          primary: false,
          trusted: true,
        },
      ],
    },
  };
  sessionsState = { sessions: [], loading: false };
  otherState = { sessions: [], loading: false, notReadyCwds: [] };
  standaloneSessions = [];

  sessionCatalogController.refreshWorkspace.mockReset();
  sessionCatalogController.renamed.mockReset();
  sessionsReload.mockClear();
  otherReload.mockClear();
  statusReload.mockClear();
  standaloneListPage
    .mockReset()
    .mockImplementation(async () => ({ sessions: standaloneSessions }));

  workspaceActions = {
    deleteSession: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => ({ displayName: 'Renamed' })),
    bindSessionPr: vi.fn(async () => ({ prs: [] })),
    exportSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html',
    })),
    restoreWorktreeSession: vi.fn(),
    cancel: vi.fn(async () => {}),
    releaseSession: vi.fn(async () => {}),
  };
  workspaceClient = {
    listWorkspaceSessionsPage: vi.fn(async () => ({ sessions: [] })),
    workspaceByCwd: vi.fn(() => workspaceClient),
    archiveSessionsData: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteSessionsData: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      errors: [],
    })),
    listStandaloneSessionsPage: standaloneListPage,
    renameStandaloneSession: vi.fn(async () => {}),
    exportStandaloneSession: vi.fn(async () => ({
      content: '<html></html>',
      filename: 'session.html',
      mimeType: 'text/html',
      format: 'html',
    })),
    archiveStandaloneSessions: vi.fn(async (ids: string[]) => ({
      archived: ids,
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    deleteStandaloneSessions: vi.fn(async (ids: string[]) => ({
      removed: ids,
      notFound: [],
      fileCleanupPending: [],
      errors: [],
    })),
    detachSession: vi.fn(async () => {}),
    updateSessionMetadata: vi.fn(async () => ({ prs: [] })),
    cancel: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    subscribeEvents: vi.fn(() => {
      throw new Error('overview cards view must not open per-session SSE');
    }),
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  rectSpy.mockRestore();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.localStorage.clear();
  window.innerWidth = 1024;
});

describe('SessionOverviewPanel list / monitor cards view', () => {
  it('defaults to the list view with a compact touch-safe view switch in the toolbar', async () => {
    sessionsState.sessions = [
      makeSession('s-active', {
        displayName: 'Active run',
        hasActivePrompt: true,
      }),
      makeSession('s-idle', { displayName: 'Idle review' }),
    ];
    renderPanel();
    await flushAsync();

    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();
    expect(viewSwitchButton('list').getAttribute('data-state')).toBe('on');
    expect(viewSwitchButton('cards').getAttribute('data-state')).toBe('off');
    expect(viewSwitchButton('list').textContent).toContain('List');
    expect(viewSwitchButton('cards').textContent).toContain('Monitor cards');
    for (const button of [
      viewSwitchButton('list'),
      viewSwitchButton('cards'),
    ]) {
      expect(button.className).toContain('min-h-11');
      expect(button.className).toContain('sm:min-h-7');
    }
    expect(
      container.querySelector('[data-web-shell-overview-status-row]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-overview-side-toggle]'),
    ).toHaveLength(1);
    expect(window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY)).toBe(
      null,
    );
  });

  it('switches to monitor cards, persists the choice, reuses loaded data without extra fetches, and filters via the overview search', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local alpha',
        hasActivePrompt: true,
      }),
    ];
    otherState.sessions = [
      makeSession('s-other', {
        workspaceCwd: '/ws-secondary',
        displayName: 'Other beta',
        hasActivePrompt: true,
      }),
    ];
    standaloneSessions = [
      makeStandalone('s-solo', {
        displayName: 'Solo gamma',
        hasActivePrompt: true,
      }),
    ];
    renderPanel();
    await flushAsync();

    const countsBefore = {
      standalone: standaloneListPage.mock.calls.length,
      otherReload: otherReload.mock.calls.length,
      sessionsReload: sessionsReload.mock.calls.length,
      statusReload: statusReload.mock.calls.length,
    };

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    expect(window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY)).toBe(
      'cards',
    );
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(0);
    expect(cardIds()).toEqual(['s-local', 's-other', 's-solo']);
    expect(
      container.querySelector('[data-web-shell-overview-status-row]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-overview-side-toggle]'),
    ).toHaveLength(1);
    const sideToggle = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-overview-side-toggle]',
    )!;
    expect(sideToggle.getAttribute('aria-label')).toBe('Side panel');
    expect(sideToggle.className).toContain('min-h-11');
    expect({
      standalone: standaloneListPage.mock.calls.length,
      otherReload: otherReload.mock.calls.length,
      sessionsReload: sessionsReload.mock.calls.length,
      statusReload: statusReload.mock.calls.length,
    }).toEqual(countsBefore);
    expect(workspaceClient.subscribeEvents).not.toHaveBeenCalled();

    const search = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search title, branch, PR or ID…"]',
    )!;
    act(() => setInputValue(search, 'Other'));
    await flushAsync();
    expect(cardIds()).toEqual(['s-other']);
    // The cards grid shares the overview's search predicate: a workspace name
    // that the overview session search does not match shows no cards either.
    act(() => setInputValue(search, 'Secondary'));
    await flushAsync();
    expect(cardIds()).toEqual([]);
    act(() => setInputValue(search, ''));
    await flushAsync();

    act(() => click(viewSwitchButton('list')));
    await flushAsync();
    expect(window.localStorage.getItem(OVERVIEW_VIEW_MODE_STORAGE_KEY)).toBe(
      'list',
    );
    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();
  });

  it('restores the persisted monitor cards view and falls back to list when storage throws', async () => {
    sessionsState.sessions = [
      makeSession('s-run', {
        displayName: 'Running job',
        hasActivePrompt: true,
      }),
    ];
    window.localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, 'cards');
    renderPanel();
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(0);

    act(() => root.unmount());
    window.localStorage.clear();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage quota');
    });
    root = createRoot(container);
    renderPanel();
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();

    expect(() => {
      act(() => click(viewSwitchButton('cards')));
    }).not.toThrow();
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
  });

  it('opens a monitor card inside the #20576 side session pane on wide desktop', async () => {
    sessionsState.sessions = [
      makeSession('s-approve', {
        displayName: 'Approve work',
        hasActivePrompt: true,
        isWaitingForPermission: true,
      }),
    ];
    const { onOpenSession } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-approve"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    await flushAsync();

    expect(onOpenSession).not.toHaveBeenCalled();
    const sidePane = container.querySelector(
      '[data-web-shell-overview-side-pane]',
    );
    expect(sidePane).not.toBeNull();
    expect(sidePane?.getAttribute('data-web-shell-overview-side-mode')).toBe(
      'split',
    );
    expect(
      container.querySelector('[data-web-shell-overview-side-title]')
        ?.textContent,
    ).toBe('Approve work');
    const grid = container.querySelector('[data-testid="monitor-card-grid"]');
    expect(grid?.className).toContain('sm:grid-cols-2');
    expect(grid?.className).not.toContain('lg:grid-cols-3');
  });

  it('keeps the narrow-width side pane overlay path for monitor cards', async () => {
    window.innerWidth = 800;
    mockContainerWidth = 800;
    sessionsState.sessions = [
      makeSession('s-narrow', {
        displayName: 'Narrow target',
        hasActivePrompt: true,
      }),
    ];
    const { onOpenSession } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-narrow"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    await flushAsync();

    expect(onOpenSession).not.toHaveBeenCalled();
    expect(
      container
        .querySelector('[data-web-shell-overview-side-pane]')
        ?.getAttribute('data-web-shell-overview-side-mode'),
    ).toBe('overlay');
  });

  it('restores a removed worktree when opening a monitor card through the shared open path', async () => {
    sessionsState.sessions = [
      makeSession('s-removed', {
        workspaceCwd: '/ws-secondary',
        displayName: 'Removed worktree task',
        hasActivePrompt: true,
        worktree: {
          slug: 'reclaimed',
          path: '/ws-secondary/.qwen/worktrees/reclaimed',
          branch: '',
          worktreeRemoved: {
            archiveKey: 's-removed.1.1.worktree-snapshot.tar.gz',
          },
          canRestore: true,
        },
      }),
    ];
    const restored = {
      sessionId: 's-removed',
      workspaceCwd: '/ws-secondary',
      detach: vi.fn(async () => undefined),
    };
    workspaceActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    const { onOpenSession } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-removed"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-open"]',
        )!
        .click();
    });
    await flushAsync();

    expect(workspaceActions.restoreWorktreeSession).toHaveBeenCalledWith(
      's-removed',
      { workspaceCwd: '/ws-secondary' },
    );
    expect(onOpenSession).toHaveBeenCalledWith(
      's-removed',
      '/ws-secondary',
      undefined,
      restored,
    );
  });

  it('stops turns from a card, routes current-session stop through actions, and wires SplitView selection', async () => {
    sessionsState.sessions = [
      makeSession('s-run', {
        displayName: 'Running task',
        hasActivePrompt: true,
      }),
      makeSession('s-current', {
        displayName: 'Current task',
        hasActivePrompt: true,
      }),
    ];
    const { onOpenSplit } = renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-run"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });
    expect(workspaceClient.cancel).toHaveBeenCalledWith('s-run', undefined, {
      cancelReason: 'user',
    });
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledWith(
      '/ws-primary',
    );

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-current"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });
    expect(workspaceActions.cancel).toHaveBeenCalledTimes(1);
    expect(sessionCatalogController.refreshWorkspace).toHaveBeenCalledTimes(2);
    expect(sessionsReload.mock.calls.length).toBeGreaterThanOrEqual(2);

    act(() => {
      container
        .querySelector<HTMLElement>('[data-session-id="s-run"]')!
        .querySelector<HTMLButtonElement>('[role="checkbox"]')!
        .click();
    });
    const openSplit = container.querySelector<HTMLButtonElement>(
      '[data-testid="monitor-open-selected-split"]',
    );
    expect(openSplit).not.toBeNull();
    act(() => openSplit!.click());
    expect(onOpenSplit).toHaveBeenCalledWith(['s-run']);
  });

  it('stops a standalone card without workspace catalog invalidation', async () => {
    standaloneSessions = [
      makeStandalone('solo-run', {
        displayName: 'Standalone task',
        hasActivePrompt: true,
      }),
    ];
    renderPanel();
    await flushAsync();
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[data-session-id="solo-run"]')!
        .querySelector<HTMLButtonElement>(
          '[data-testid="live-monitor-card-stop"]',
        )!
        .click();
    });

    expect(workspaceClient.cancel).toHaveBeenCalledWith('solo-run', undefined, {
      cancelReason: 'user',
    });
    expect(sessionCatalogController.refreshWorkspace).not.toHaveBeenCalled();
  });

  it('disables monitor cards in Managed-only view, auto-falls back to the managed list, and restores cards when leaving it', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local task',
        hasActivePrompt: true,
      }),
    ];
    window.localStorage.setItem(OVERVIEW_VIEW_MODE_STORAGE_KEY, 'cards');
    const provider = makeManagedProvider();
    renderPanel({ managedFleet: { provider } });
    await flushAsync();

    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    const managedTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="managed"]',
    )!;
    expect(managedTab).not.toBeNull();
    act(() => click(managedTab));
    await flushAsync();

    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-web-shell-managed-fleet-section]'),
    ).not.toBeNull();
    expect(viewSwitchButton('cards').disabled).toBe(true);
    expect(viewSwitchButton('list').disabled).toBe(true);
    expect(viewSwitchButton('list').getAttribute('data-state')).toBe('on');
    expect(viewSwitchButton('cards').getAttribute('title')).toContain(
      'Managed-only view',
    );
    expect(viewSwitchButton('cards').getAttribute('aria-label')).toContain(
      'Managed-only view',
    );
    expect(
      container.querySelector('[data-testid="overview-view-managed-hint"]')
        ?.textContent,
    ).toContain('Managed-only view');
    expect(
      container.querySelector('[data-testid="overview-view-managed-hint"]')
        ?.textContent,
    ).toContain('local sessions only');

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();

    const localTab = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-fleet-provider-filter="local"]',
    )!;
    act(() => click(localTab));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="overview-view-managed-hint"]'),
    ).toBeNull();
    expect(viewSwitchButton('cards').disabled).toBe(false);
  });

  it('applies the shared workspace filter consistently to monitor cards, including standalone sessions', async () => {
    connectionState.capabilities!.workspaces = [
      ...(connectionState.capabilities!.workspaces ?? []),
      {
        cwd: '/internal/standalone',
        displayName: 'Conversations',
        primary: false,
        trusted: true,
        kind: 'live',
      },
    ];
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local alpha',
        hasActivePrompt: true,
      }),
    ];
    otherState.sessions = [
      makeSession('s-other', {
        workspaceCwd: '/ws-secondary',
        displayName: 'Other beta',
        hasActivePrompt: true,
      }),
    ];
    standaloneSessions = [
      makeStandalone('s-solo', {
        displayName: 'Solo gamma',
        hasActivePrompt: true,
      }),
    ];
    renderPanel();
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Filter by workspace:"]',
    )!;
    act(() => click(trigger));
    const panel = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Filter by workspace"]',
    )!;
    expect(panel).not.toBeNull();
    const findOption = (text: string) =>
      Array.from(panel.querySelectorAll('label')).find(
        (label) => label.textContent?.trim() === text,
      )!;
    act(() =>
      click(findOption('No workspace').querySelector('[role="checkbox"]')!),
    );
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    act(() =>
      click(findOption('Secondary').querySelector('[role="checkbox"]')!),
    );
    await flushAsync();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(cardIds()).toEqual(['s-local']);
  });

  it('ignores the hidden list status filter for Managed fleet sections in cards view', async () => {
    sessionsState.sessions = [
      makeSession('s-local', {
        displayName: 'Local task',
        hasActivePrompt: true,
      }),
    ];
    const provider = makeManagedProvider();
    const managedSession = {
      workspace: { workspaceId: 'ws-m1', cwdRelative: '.' },
      createdAt: 1_700_000_000_000,
      admittedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_020_000,
      lifecycleStatus: 'active',
      runtimeReady: true,
      runtimeState: 'ready',
      capabilities: {
        canSend: false,
        canCancel: true,
        actions: true,
        tasks: true,
      },
    };
    (
      provider.listSessions as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      sessions: [
        {
          ...managedSession,
          sessionId: 'ms-run',
          title: 'Running task',
          phase: 'agent_running',
        },
        {
          ...managedSession,
          sessionId: 'ms-failed',
          title: 'Failed task',
          phase: 'failed',
        },
      ],
    });
    renderPanel({ managedFleet: { provider } });
    await flushAsync();
    const managedRows = () =>
      container.querySelectorAll('[data-web-shell-managed-fleet-row]');
    expect(managedRows()).toHaveLength(2);

    act(() =>
      click(
        container.querySelector(
          '[data-web-shell-overview-filter="attention"]',
        )!,
      ),
    );
    await flushAsync();
    expect(managedRows()).toHaveLength(1);

    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-overview-status-row]'),
    ).toBeNull();
    expect(managedRows()).toHaveLength(2);
  });

  it('localizes the view switch and monitor cards in zh-CN while keeping mobile touch targets', async () => {
    sessionsState.sessions = [
      makeSession('s-zh', {
        displayName: '中文任务',
        hasActivePrompt: true,
      }),
    ];
    renderPanel({ language: 'zh-CN' });
    await flushAsync();

    expect(viewSwitchButton('list').textContent).toContain('列表');
    expect(viewSwitchButton('cards').textContent).toContain('监控卡片');
    expect(viewSwitchButton('list').className).toContain('min-h-11');
    expect(viewSwitchButton('cards').className).toContain('min-h-11');
    act(() => click(viewSwitchButton('cards')));
    await flushAsync();
    expect(container.textContent).toContain('全部活跃');
    expect(container.textContent).toContain('异常与待干预');
    expect(cardIds()).toEqual(['s-zh']);
  });
});
