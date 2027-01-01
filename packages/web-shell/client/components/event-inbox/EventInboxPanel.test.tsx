// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonSessionSummary,
  type DaemonStatusReport,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

vi.mock('../../navigation', () => ({
  useWebShellNavigation: () => ({ basePath: '' }),
}));

const mocks = vi.hoisted(() => ({
  scopedSessions: [] as DaemonSessionSummary[],
  available: true,
  stale: false,
  notReadyCwds: [] as string[],
  otherSessions: [] as DaemonSessionSummary[],
  standaloneSessions: [] as DaemonSessionSummary[],
  statusReport: undefined as DaemonStatusReport | undefined,
  outerConnection: {
    status: 'connected' as const,
    sessionId: 'sess-perm' as string | undefined,
    workspaceCwd: '/repo/alpha' as string | undefined,
    clientId: 'outer-client-1',
    sessionContext: undefined as { kind: 'standalone' } | undefined,
    capabilities: {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'ws-a', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'ws-b', cwd: '/repo/beta', primary: false, trusted: true },
      ],
      features: [
        'session_live_state',
        'session_live_state_batch',
        'session_archive',
        'standalone_sessions',
        'sessions.standalone',
      ],
    },
  },
  suspendOuterSseCalls: [] as boolean[],
  mountedProviders: [] as Array<{
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: unknown;
    clientId?: string;
  }>,
  unmountedProviders: [] as string[],
  cancelCurrent: vi.fn().mockResolvedValue(undefined),
  cancelSession: vi.fn().mockResolvedValue(undefined),
  releaseSession: vi.fn().mockResolvedValue(undefined),
  archiveSessionsData: vi.fn().mockResolvedValue({
    archived: ['sess-merged'],
    alreadyArchived: [],
    notFound: [],
    errors: [],
  }),
  archiveStandaloneSessions: vi.fn().mockResolvedValue({
    archived: [],
    alreadyArchived: [],
    notFound: [],
    errors: [],
  }),
  refreshWorkspace: vi.fn(),
  reloadScoped: vi.fn(),
  reloadOther: vi.fn(),
  reloadStatus: vi.fn(),
  mockContainerWidth: 1280,
}));

const mockClient = {
  getInboxAgent: vi.fn().mockResolvedValue(undefined),
  getInboxEvent: vi.fn(),
  getInboxAgentSettings: vi.fn(),
  getInboxAgentStatus: vi.fn(),
  listInboxCases: vi.fn(),
  analyzeInbox: vi.fn(),
  cancel: mocks.cancelSession,
  closeSession: mocks.releaseSession,
  archiveSessionsData: mocks.archiveSessionsData,
  workspaceByCwd: () => ({
    archiveSessionsData: mocks.archiveSessionsData,
  }),
  archiveStandaloneSessions: mocks.archiveStandaloneSessions,
  detachSession: vi.fn().mockResolvedValue(undefined),
  listStandaloneSessionsPage: vi.fn(async () => ({
    sessions: mocks.standaloneSessions,
  })),
  getSessionsLiveState: vi.fn(),
};
const mockActions = {
  restoreWorktreeSession: vi.fn(),
  cancel: mocks.cancelCurrent,
  releaseSession: mocks.releaseSession,
};
const mockCatalogController = {
  refreshWorkspace: mocks.refreshWorkspace,
};
const mockLiveStateCoverage = {
  isEnabled: () => true,
};
const mockAvailabilityController = {
  getSnapshot: () => 'available' as const,
};

const MockInnerSessionContext = createContext<{
  sessionId?: string;
  status: 'connected' | 'disconnected';
}>({ sessionId: undefined, status: 'disconnected' });

let baseUrl = 'https://external.example';
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.outerConnection,
  useWorkspace: () => ({
    baseUrl,
    capabilities: mocks.outerConnection.capabilities,
    client: mockClient,
  }),
  useActions: () => mockActions,
  useStatusReport: () => ({
    report: mocks.statusReport,
    loading: false,
    reload: mocks.reloadStatus,
  }),
  useSettings: () => ({ status: undefined, settings: [] }),
  useSession: () => {
    const inner = useContext(MockInnerSessionContext);
    return {
      connection: {
        status: inner.status,
        sessionId: inner.sessionId,
        sessionArchived: false,
      },
    };
  },
  DaemonSessionProvider: ({
    sessionId,
    workspaceCwd,
    sessionContext,
    clientId,
    children,
  }: {
    sessionId?: string;
    workspaceCwd?: string;
    sessionContext?: unknown;
    clientId?: string;
    children: ReactNode;
  }) => {
    const mountPropsRef = useRef({
      sessionId,
      workspaceCwd,
      sessionContext,
      clientId,
    });
    useEffect(() => {
      const initial = mountPropsRef.current;
      mocks.mountedProviders.push(initial);
      return () => {
        if (initial.sessionId) mocks.unmountedProviders.push(initial.sessionId);
      };
    }, []);
    return (
      <MockInnerSessionContext.Provider
        value={{ sessionId, status: 'connected' }}
      >
        <div
          data-testid="mock-session-provider"
          data-session-id={sessionId}
          data-workspace-cwd={workspaceCwd ?? ''}
          data-client-id={clientId ?? ''}
        >
          {children}
        </div>
      </MockInnerSessionContext.Provider>
    );
  },
}));

vi.mock('../../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => (mocks.available ? 'available' : 'unavailable'),
  useDaemonAvailabilityController: () => mockAvailabilityController,
}));

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: (suspended: boolean) => {
    mocks.suspendOuterSseCalls.push(suspended);
  },
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    sessions: mocks.scopedSessions,
    stale: mocks.stale,
    loading: false,
    error: null,
    reload: mocks.reloadScoped,
  }),
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: mocks.otherSessions,
    notReadyCwds: mocks.notReadyCwds,
    reload: mocks.reloadOther,
  }),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => mockCatalogController,
  useWorkspaceLiveStateCoverage: () => mockLiveStateCoverage,
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({
    sessionId,
    title,
    embedded,
  }: {
    sessionId?: string;
    title?: string;
    embedded?: boolean;
  }) => (
    <div
      data-testid="mock-chat-pane"
      data-session-id={sessionId}
      data-embedded={String(Boolean(embedded))}
    >
      ChatPane: {title ?? sessionId}
    </div>
  ),
}));

import { EventInboxPanel } from './EventInboxPanel';

function makeSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-1',
    displayName: 'Alpha Session',
    workspaceCwd: '/repo/alpha',
    updatedAt: '2026-12-14T10:00:00.000Z',
    hasActivePrompt: false,
    ...overrides,
  };
}

class MockResizeObserver {
  private readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    this.callback(
      [
        {
          target,
          contentRect: {
            width: mocks.mockContainerWidth,
            height: 800,
          } as DOMRectReadOnly,
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        },
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

describe('EventInboxPanel', () => {
  let rectSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    window.localStorage.clear();
    baseUrl = 'https://external.example';
    mocks.scopedSessions = [];
    mocks.otherSessions = [];
    mocks.standaloneSessions = [];
    mocks.statusReport = undefined;
    mocks.outerConnection.capabilities.features = [
      'session_live_state',
      'session_live_state_batch',
      'session_archive',
      'session_archive_idle_guard',
      'session_delete_idle_guard',
      STANDALONE_SESSIONS_CAPABILITY,
    ];
    mocks.outerConnection.sessionId = 'sess-perm';
    mocks.outerConnection.workspaceCwd = '/repo/alpha';
    mocks.suspendOuterSseCalls = [];
    mocks.mountedProviders = [];
    mocks.unmountedProviders = [];
    mocks.mockContainerWidth = 1280;
    mocks.cancelCurrent.mockClear();
    mocks.cancelSession.mockClear();
    mocks.releaseSession.mockClear();
    mocks.archiveSessionsData.mockClear();
    mocks.refreshWorkspace.mockClear();
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(
        () =>
          ({
            width: mocks.mockContainerWidth,
            height: 800,
            left: 0,
            top: 0,
            right: mocks.mockContainerWidth,
            bottom: 800,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect,
      );
  });

  afterEach(() => {
    cleanup();
    rectSpy?.mockRestore();
    vi.unstubAllGlobals();
  });

  it('keeps a deep-linked historical number read-only and reloadable across viewports', async () => {
    mocks.mockContainerWidth = 360;
    mocks.scopedSessions = [
      makeSession({ hasTurnError: true, sessionId: 'E123' }),
    ];
    mockClient.getInboxEvent.mockReset();
    const historical = {
      id: 'historical-event',
      version: 'v1',
      kind: 'turn_completed',
      eventNumber: 123,
      summary: 'Earlier failure',
      sessionId: 'E123',
      occurredAt: 1,
    };
    mockClient.getInboxEvent
      .mockResolvedValueOnce({ event: historical })
      .mockResolvedValueOnce({ event: historical });
    history.replaceState(
      null,
      '',
      '/event-inbox?lang=en&inboxEvent=E123#history',
    );
    try {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
      expect(await screen.findByText('Earlier failure')).toBeTruthy();
      expect(mockClient.getInboxEvent).toHaveBeenCalledWith(
        123,
        expect.any(AbortSignal),
      );
      expect(screen.queryByTestId('event-inbox-card')).toBeNull();
      expect(screen.queryByTestId('event-inbox-side-pane')).toBeNull();
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull();
      expect(screen.queryByTestId('event-inbox-ack-visible')).toBeNull();
      expect(screen.queryByTestId('event-inbox-tab-all')).toBeNull();
      expect(screen.queryByTestId('event-inbox-filter-all')).toBeNull();
      expect(new URL(location.href).searchParams.get('inboxEvent')).toBe(
        'E123',
      );
      expect(new URL(location.href).searchParams.get('lang')).toBe('en');
      expect(location.hash).toBe('#history');

      cleanup();
      mocks.mockContainerWidth = 1280;
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
      expect(await screen.findByText('Earlier failure')).toBeTruthy();
      expect(mockClient.getInboxEvent).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('event-inbox-number-placeholder')).toBeTruthy();
      expect(screen.queryByTestId('event-inbox-placeholder')).toBeNull();
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull();
      expect(screen.queryByTestId('event-inbox-ack-visible')).toBeNull();

      fireEvent.change(screen.getByTestId('event-inbox-search'), {
        target: { value: '' },
      });
      expect(await screen.findByTestId('event-inbox-card')).toBeTruthy();
      await waitFor(() =>
        expect(new URL(location.href).searchParams.has('inboxEvent')).toBe(
          false,
        ),
      );
      expect(new URL(location.href).searchParams.get('lang')).toBe('en');
      expect(location.hash).toBe('#history');
    } finally {
      history.replaceState(null, '', '/');
    }
  });

  it('clears inboxEvent after leaving the event inbox route', () => {
    mocks.scopedSessions = [makeSession({ hasTurnError: true })];
    mockClient.getInboxEvent.mockReset();
    history.replaceState(null, '', '/event-inbox?inboxEvent=E123');
    try {
      const view = render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
      expect(screen.getByTestId('event-inbox-workbench')).toBeTruthy();
      history.replaceState(null, '', '/session/next?inboxEvent=E123');
      view.unmount();
      expect(new URL(location.href).searchParams.has('inboxEvent')).toBe(false);
    } finally {
      history.replaceState(null, '', '/');
    }
  });

  it.each(['assist', 'off', 'unsupported', 'failed'])(
    'discovers %s without running analysis',
    async (mode) => {
      mocks.scopedSessions = [makeSession({ hasTurnError: true })];
      mockClient.listInboxCases.mockClear();
      mockClient.getInboxAgentSettings.mockClear();
      mockClient.getInboxAgentStatus.mockClear();
      mockClient.getInboxAgent.mockResolvedValueOnce({
        models: [],
        messages: [],
      });
      if (mode === 'unsupported') {
        mockClient.getInboxAgentStatus.mockRejectedValueOnce({ status: 404 });
        mockClient.getInboxAgentSettings.mockRejectedValueOnce({ status: 404 });
      } else {
        const activeMode = mode === 'failed' ? 'assist' : mode;
        mockClient.getInboxAgentStatus.mockResolvedValue({ mode: activeMode });
        mockClient.getInboxAgentSettings.mockResolvedValue({
          settings: { mode: activeMode },
        });
      }
      if (mode === 'failed')
        mockClient.listInboxCases.mockRejectedValueOnce(new Error());
      else mockClient.listInboxCases.mockResolvedValue({ items: [] });
      await act(async () => {
        render(
          <I18nProvider language="en">
            <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
          </I18nProvider>,
        );
      });
      expect(mockClient.getInboxAgentStatus).toHaveBeenCalled();
      expect(mockClient.listInboxCases).toHaveBeenCalledTimes(
        mode === 'assist' || mode === 'failed' ? 1 : 0,
      );
      expect(mockClient.analyzeInbox).not.toHaveBeenCalled();
      if (mode === 'assist') {
        expect(screen.getByText('Needs my decision')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'All events' }));
        expect(
          screen
            .getByTestId('event-inbox-tab-all')
            .getAttribute('aria-selected'),
        ).toBe('true');
        const search = screen.getByTestId('event-inbox-search');
        expect(search.closest('details')?.open).toBe(false);
        fireEvent.click(screen.getByText('Filters'));
        fireEvent.change(search, { target: { value: 'unmatched' } });
        expect(screen.getByText('No matches')).toBeTruthy();
        fireEvent.click(screen.getByText('Needs my decision'));
        fireEvent.click(await screen.findByText(/Needs human attention/));
        fireEvent.click(screen.getByRole('button', { name: /Alpha Session/ }));
        expect(screen.getByTestId('event-inbox-side-archive')).toBeTruthy();
        expect((search as HTMLInputElement).value).toBe('unmatched');
        fireEvent.change(search, { target: { value: '' } });
      }
      expect(screen.queryByRole('region', { name: 'Inbox Agent' })).toBeNull();
      expect(screen.getByTestId('event-inbox-card')).toBeTruthy();
    },
  );

  it('loads only local alerts outside the inbox and hides unavailable snapshots', async () => {
    let resolveAlerts!: (response: Response) => void;
    const fetch = vi.fn().mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveAlerts = resolve;
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const view = () => (
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>
    );
    const { rerender, container } = render(view());
    expect(fetch).not.toHaveBeenCalled();
    baseUrl = window.location.origin;
    rerender(view());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const liveRegion = container.querySelector(
      '[aria-live="polite"][aria-atomic="true"]',
    ) as HTMLElement | null;
    expect(liveRegion).not.toBeNull();
    expect(liveRegion!.textContent).toBe('');
    await act(async () => {
      resolveAlerts(
        Response.json({
          alerts: [
            {
              kind: 'new_remote',
              sourceIp: '192.0.2.42',
              timestamp: '2026-12-15T00:00:00Z',
            },
          ],
        }),
      );
    });
    expect(await screen.findByText('192.0.2.42')).toBeTruthy();
    expect(liveRegion!.textContent).toContain('192.0.2.42');
    const alertRegion = screen.getByRole('status', {
      name: 'Local daemon alerts',
    });
    expect(alertRegion.textContent).toContain('192.0.2.42');
    expect(alertRegion.tabIndex).toBe(0);
    expect(screen.queryByTestId('event-inbox-card')).toBeNull();
    expect(JSON.stringify(window.localStorage)).not.toContain('192.0.2.42');
    for (const [status, body] of [
      [
        403,
        {
          alerts: [
            {
              kind: 'auth_failures',
              sourceIp: '198.51.100.99',
              timestamp: '2026-12-15T00:00:00Z',
            },
          ],
        },
      ],
      [404, null],
      [503, { error: 'audit_disabled' }],
    ] as const) {
      let resolveRefresh!: (response: Response) => void;
      fetch.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        }),
      );
      fireEvent.click(screen.getByTestId('event-inbox-refresh'));
      await act(async () => {
        resolveRefresh(
          body
            ? Response.json(body, { status })
            : new Response(null, { status }),
        );
      });
      expect(screen.queryByText('192.0.2.42')).toBeNull();
      expect(screen.queryByText('198.51.100.99')).toBeNull();
      expect(
        screen.queryByText('Could not check local daemon alerts.'),
      ).toBeNull();
    }
    fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    });
    await waitFor(() =>
      expect(
        screen.getByText('Could not check local daemon alerts.'),
      ).toBeTruthy(),
    );
    fetch.mockResolvedValueOnce(
      Response.json({ error: 'audit_disabled' }, { status: 503 }),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    });
    await waitFor(() =>
      expect(
        screen.queryByText('Could not check local daemon alerts.'),
      ).toBeNull(),
    );
    fetch.mockRejectedValueOnce(new TypeError('network down'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    });
    await waitFor(() =>
      expect(
        screen.getByText('Could not check local daemon alerts.'),
      ).toBeTruthy(),
    );
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(
      Array(7).fill(`${baseUrl}/daemon/audit?alerts=1`),
    );
  });

  it('refuses a newly queued session after the archive confirmation opens', async () => {
    mocks.scopedSessions = [makeSession({ hasTurnError: true })];
    const view = () => (
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>
    );
    const { rerender } = render(view());
    fireEvent.click(await screen.findByTestId('event-inbox-card'));
    fireEvent.click(screen.getByTestId('event-inbox-side-archive'));
    mocks.scopedSessions = [
      makeSession({ hasTurnError: true, pendingPromptCount: 1 }),
    ];
    rerender(view());
    fireEvent.click(screen.getByTestId('event-inbox-confirm'));
    expect(await screen.findByTestId('event-inbox-retry')).toBeTruthy();
    expect(mocks.archiveSessionsData).not.toHaveBeenCalled();
  });

  it('hands off a restored snapshot and keeps delete out of worktree actions', async () => {
    const open = vi.fn(
      (
        _sessionId: string,
        _workspaceCwd?: string,
        _context?: unknown,
        _restored?: unknown,
        options?: { onRestoreAccepted?: () => void },
      ) => {
        options?.onRestoreAccepted?.();
      },
    );
    mocks.outerConnection.capabilities.features.push(
      'session_worktree_restore_v1',
    );
    mocks.scopedSessions = [
      makeSession({
        hasTurnError: true,
        worktree: {
          slug: 'gone',
          path: '/repo/alpha/gone',
          branch: '',
          worktreeRemoved: { archiveKey: 'snap' },
          canRestore: true,
        },
      }),
    ];
    const restored = { detach: vi.fn() };
    mockActions.restoreWorktreeSession.mockResolvedValueOnce(restored);
    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={open} />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByTestId('event-inbox-card'));
    expect(screen.queryByTestId('event-inbox-side-more')).toBeNull();
    expect(
      screen
        .getByTestId('event-inbox-fallback-detail')
        .contains(screen.getByTestId('event-inbox-side-archive')),
    ).toBe(true);
    fireEvent.click(screen.getByTestId('event-inbox-restore-worktree'));
    expect(mockActions.restoreWorktreeSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('event-inbox-confirm'));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        'sess-1',
        '/repo/alpha',
        undefined,
        restored,
        { onRestoreAccepted: expect.any(Function) },
      ),
    );
    expect(restored.detach).not.toHaveBeenCalled();
  });

  it('uses only current trusted rows for progress without opening a session or fetching history', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const scopes = mocks.outerConnection.capabilities;
    const original = scopes.workspaces;
    scopes.features = ['session_live_state'];
    mockClient.getSessionsLiveState.mockClear();
    mockClient.listStandaloneSessionsPage.mockClear();
    const row = (name: string) =>
      makeSession({
        displayName: `Task ${name}`,
        workspaceCwd: `/repo/${name}`,
        hasTurnError: true,
        goal: {
          status: 'active',
          objective: `goal-${name}`,
          updatedAt: '2026-12-13T10:00:00Z',
        },
      });
    mocks.scopedSessions = [row('alpha')];
    mocks.otherSessions = [row('beta')];
    const panel = () => (
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>
    );
    const { rerender } = render(panel());
    const progress = (name: string) =>
      screen
        .getByText(`Task ${name}`)
        .closest('[data-testid="event-inbox-card"]')
        ?.querySelector('[data-web-shell-session-progress]');
    try {
      expect(await screen.findAllByTestId('event-inbox-card')).toHaveLength(2);
      expect(progress('alpha')?.textContent).toContain('goal-alpha');
      expect(progress('beta')?.textContent).toContain('goal-beta');
      mocks.notReadyCwds = ['/repo/beta'];
      rerender(panel());
      expect(progress('beta')).toBeNull();
      mocks.notReadyCwds = [];
      mocks.stale = true;
      rerender(panel());
      expect(progress('alpha')).toBeNull();
      expect(progress('beta')?.textContent).toContain('goal-beta');
      mocks.stale = false;
      scopes.workspaces = original.map((entry) => ({
        ...entry,
        trusted: entry.primary,
      }));
      rerender(panel());
      expect(progress('beta')).toBeNull();
      expect(progress('alpha')?.textContent).toContain('goal-alpha');
      mocks.available = false;
      rerender(panel());
      expect(progress('alpha')).toBeNull();
      mocks.available = true;
      mocks.scopedSessions = [{ ...row('alpha'), hasTurnError: false }];
      rerender(panel());
      fireEvent.click(screen.getByTestId('event-inbox-tab-resolved'));
      expect(progress('alpha')).toBeNull();
      expect(mocks.mountedProviders).toHaveLength(0);
      expect(mockClient.getSessionsLiveState).not.toHaveBeenCalled();
      expect(mockClient.listStandaloneSessionsPage).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      scopes.workspaces = original;
      mocks.available = true;
      mocks.stale = false;
      mocks.notReadyCwds = [];
    }
  });

  it('opens selected event in right-side interactive pane, suspends duplicate outer SSE, and switches single active provider', async () => {
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'sess-perm',
        displayName: 'Approval Task',
        isWaitingForPermission: true,
        hasActivePrompt: true,
      }),
      makeSession({
        sessionId: 'sess-err',
        displayName: 'Error Task',
        hasTurnError: true,
      }),
    ];
    mocks.otherSessions = [
      makeSession({
        sessionId: 'sess-pr',
        displayName: 'PR Beta Task',
        workspaceCwd: '/repo/beta',
        prs: [
          {
            number: 20433,
            url: 'https://github.com/QwenLM/qwen-code/pull/20433',
            state: 'open',
            activity: { checks: 'failing', failingChecksTotal: 2 },
          },
        ],
      }),
    ];

    render(
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces
          onOpenSession={vi.fn()}
          onOpenDaemonStatus={vi.fn()}
        />
      </I18nProvider>,
    );

    const cards = await screen.findAllByTestId('event-inbox-card');
    expect(cards).toHaveLength(3);
    expect(screen.getByTestId('event-inbox-placeholder')).toBeTruthy();

    // Select first (P0 approval matching outerConnection.sessionId === 'sess-perm').
    fireEvent.click(cards[0]!);
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('sess-perm');
    });
    expect(
      screen.getByTestId('mock-chat-pane').getAttribute('data-embedded'),
    ).toBe('true');
    expect(mocks.suspendOuterSseCalls.at(-1)).toBe(true);
    // Inbox list remains mounted alongside the right pane.
    expect(screen.getByTestId('event-inbox-list-pane')).toBeTruthy();

    // Select a different session in the SAME workspace (/repo/alpha): outer SSE must NOT suspend (m21).
    fireEvent.click(cards[1]!);
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('sess-err');
    });
    expect(mocks.unmountedProviders).toContain('sess-perm');
    expect(mocks.suspendOuterSseCalls.at(-1)).toBe(false);

    // Switch to the secondary workspace PR event: previous provider unmounts and outer SSE stays unsuspended.
    fireEvent.click(cards[2]!);
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('sess-pr');
    });
    expect(mocks.unmountedProviders).toContain('sess-err');
    expect(
      screen
        .getByTestId('mock-session-provider')
        .getAttribute('data-workspace-cwd'),
    ).toBe('/repo/beta');
    expect(mocks.suspendOuterSseCalls.at(-1)).toBe(false);
  });

  it('remounts side-pane provider when switching between two workspaces that share the same sessionId and yields Escape to open modals', async () => {
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'shared-id',
        displayName: 'Alpha Shared',
        workspaceCwd: '/repo/alpha',
        hasTurnError: true,
        updatedAt: '2026-12-14T10:05:00.000Z',
      }),
    ];
    mocks.otherSessions = [
      makeSession({
        sessionId: 'shared-id',
        displayName: 'Beta Shared',
        workspaceCwd: '/repo/beta',
        hasTurnError: true,
        updatedAt: '2026-12-14T10:04:00.000Z',
      }),
    ];

    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );

    const cards = await screen.findAllByTestId('event-inbox-card');
    expect(cards).toHaveLength(2);
    fireEvent.click(cards[0]!);
    await waitFor(() => {
      expect(
        screen
          .getByTestId('mock-session-provider')
          .getAttribute('data-workspace-cwd'),
      ).toBe('/repo/alpha');
    });

    // Switch to same sessionId in /repo/beta: provider key includes workspaceCwd so old provider unmounts (m22).
    fireEvent.click(cards[1]!);
    await waitFor(() => {
      expect(
        screen
          .getByTestId('mock-session-provider')
          .getAttribute('data-workspace-cwd'),
      ).toBe('/repo/beta');
    });
    expect(mocks.unmountedProviders).toContain('shared-id');

    // Open modal surface in DOM: capture-phase Escape must NOT close the side pane or stop propagation.
    const modal = document.createElement('div');
    modal.setAttribute('data-slot', 'dialog-content');
    modal.setAttribute('data-state', 'open');
    document.body.appendChild(modal);
    try {
      const bubbleSpy = vi.fn();
      window.addEventListener('keydown', bubbleSpy);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      window.removeEventListener('keydown', bubbleSpy);
      expect(screen.getByTestId('event-inbox-side-pane')).toBeTruthy();
      expect(bubbleSpy).toHaveBeenCalledTimes(1);
    } finally {
      modal.remove();
    }

    // With no open modal, capture-phase Escape closes the side pane AND stops propagation so App does not tear down the workbench.
    const appBubbleSpy = vi.fn();
    window.addEventListener('keydown', appBubbleSpy);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    window.removeEventListener('keydown', appBubbleSpy);
    expect(appBubbleSpy).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByTestId('event-inbox-placeholder')).toBeTruthy();
    });
  });

  it('surfaces live running -> idle transitions and keeps side pane open with resolved banner when approval clears', async () => {
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'sess-perm',
        displayName: 'Approval Task',
        isWaitingForPermission: true,
        hasActivePrompt: true,
      }),
      makeSession({
        sessionId: 'sess-run',
        displayName: 'Long Build',
        hasActivePrompt: true,
      }),
    ];

    const { rerender } = render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );

    const initialCards = await screen.findAllByTestId('event-inbox-card');
    expect(initialCards).toHaveLength(1);
    fireEvent.click(initialCards[0]!);
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('sess-perm');
    });

    // Approval clears to running AND Long Build transitions running -> idle.
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'sess-perm',
        displayName: 'Approval Task',
        isWaitingForPermission: false,
        hasActivePrompt: true,
      }),
      makeSession({
        sessionId: 'sess-run',
        displayName: 'Long Build',
        hasActivePrompt: false,
      }),
    ];
    rerender(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );

    await waitFor(() => {
      const nextCards = screen.getAllByTestId('event-inbox-card');
      expect(nextCards).toHaveLength(1);
      expect(nextCards[0]?.getAttribute('data-event-kind')).toBe(
        'turn_completed',
      );
    });

    // Side pane was NOT yanked away from sess-perm; it shows the resolved banner instead.
    expect(
      screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
    ).toBe('sess-perm');
    expect(
      screen.getByTestId('event-inbox-side-context').textContent,
    ).toContain('This event has resolved');
  });

  it('supports Done & Next, Alt+Arrow navigation, Escape close, and ignores Escape while editing search', async () => {
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'err-1',
        displayName: 'First Error',
        hasTurnError: true,
        updatedAt: '2026-12-14T10:05:00.000Z',
      }),
      makeSession({
        sessionId: 'err-2',
        displayName: 'Second Error',
        hasTurnError: true,
        updatedAt: '2026-12-14T10:04:00.000Z',
      }),
    ];

    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );

    // Click Start Triage from placeholder to select first event.
    fireEvent.click(await screen.findByTestId('event-inbox-start-triage'));
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('err-1');
    });

    // Alt+ArrowDown advances to err-2; Alt+ArrowUp goes back to err-1.
    fireEvent.keyDown(window, { key: 'ArrowDown', altKey: true });
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('err-2');
    });
    fireEvent.keyDown(window, { key: 'ArrowUp', altKey: true });
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('err-1');
    });

    // Escape and Alt shortcuts inside search input must NOT hijack editing or close/advance the right pane.
    const search = screen.getByTestId('event-inbox-search');
    fireEvent.keyDown(search, { key: 'Escape' });
    fireEvent.keyDown(search, { key: 'ArrowDown', altKey: true });
    fireEvent.keyDown(search, { code: 'KeyE', key: 'e', altKey: true });
    expect(screen.getByTestId('event-inbox-side-pane')).toBeTruthy();
    expect(
      screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
    ).toBe('err-1');

    // Done & Next acknowledges err-1 and advances straight to err-2.
    fireEvent.click(screen.getByTestId('event-inbox-done-and-next'));
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('err-2');
    });
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);

    // Escape outside inputs closes the right pane back to placeholder.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.getByTestId('event-inbox-placeholder')).toBeTruthy();
    });
  });

  it('uses an in-panel overlay on narrow viewports while preserving search and filters', async () => {
    mocks.mockContainerWidth = 420;
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'err-narrow',
        displayName: 'Mobile Triage Task',
        hasTurnError: true,
      }),
      makeSession({
        sessionId: 'err-other',
        displayName: 'Unrelated Failure',
        hasTurnError: true,
      }),
    ];

    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );

    const search = screen.getByTestId('event-inbox-search') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'Mobile' } });
    await waitFor(() => {
      expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    });

    const card = screen.getAllByTestId('event-inbox-card')[0] as HTMLElement;
    card.focus();
    fireEvent.click(card);
    await waitFor(() => {
      expect(screen.getByTestId('event-inbox-narrow-overlay')).toBeTruthy();
    });
    const listPane = screen.getByTestId('event-inbox-list-pane');
    expect(listPane.hasAttribute('inert')).toBe(true);
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByTestId('event-inbox-narrow-overlay'),
      );
    });

    fireEvent.click(screen.getByTestId('event-inbox-side-back'));
    await waitFor(() => {
      expect(screen.queryByTestId('event-inbox-narrow-overlay')).toBeNull();
    });
    expect(listPane.hasAttribute('inert')).toBe(false);
    await waitFor(() => {
      expect(document.activeElement).toBe(card);
    });
    // Search state stayed intact because inbox stayed mounted underneath.
    expect(
      (screen.getByTestId('event-inbox-search') as HTMLInputElement).value,
    ).toBe('Mobile');
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
  });

  it('renders diagnostic fallback for daemon issues and open-full fallback for voice/removed worktrees, plus inline archive', async () => {
    const onOpenDaemonStatus = vi.fn();
    const onOpenSession = vi.fn();
    mocks.statusReport = {
      issues: [
        {
          code: 'channel_restore_failed',
          severity: 'error',
          message: 'GitHub rate limit reached',
          section: 'channels',
        },
      ],
    } as DaemonStatusReport;
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'voice-1',
        displayName: 'Voice Call',
        sourceType: 'qwen-live',
        hasTurnError: true,
      }),
      makeSession({
        sessionId: 'sess-merged',
        displayName: 'Merged Cleanup',
        prs: [
          {
            number: 20447,
            url: 'https://github.com/QwenLM/qwen-code/pull/20447',
            state: 'merged',
          },
        ],
      }),
    ];

    render(
      <I18nProvider language="zh-CN">
        <EventInboxPanel
          includeOtherWorkspaces
          onOpenSession={onOpenSession}
          onOpenDaemonStatus={onOpenDaemonStatus}
        />
      </I18nProvider>,
    );

    expect(screen.getByText('事件收件箱')).toBeTruthy();
    const primaryCards = await screen.findAllByTestId('event-inbox-card');
    expect(primaryCards).toHaveLength(2);
    expect(
      screen
        .getByTestId('event-inbox-merged-group')
        .getAttribute('data-expanded'),
    ).toBe('false');

    // Click voice error card -> fallback detail + Open in main view.
    const voiceCard = primaryCards.find(
      (el) => el.getAttribute('data-event-kind') === 'turn_errored',
    )!;
    fireEvent.click(voiceCard);
    expect(
      await screen.findByTestId('event-inbox-fallback-detail'),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-fallback-open-full'));
    expect(onOpenSession).toHaveBeenCalledWith(
      'voice-1',
      '/repo/alpha',
      undefined,
    );

    // Click daemon issue card -> diagnostic card + Open Daemon Status.
    const issueCard = primaryCards.find(
      (el) => el.getAttribute('data-event-kind') === 'daemon_issue',
    )!;
    fireEvent.click(issueCard);
    expect(
      await screen.findByTestId('event-inbox-daemon-issue-detail'),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-open-daemon-status'));
    expect(onOpenDaemonStatus).toHaveBeenCalledTimes(1);

    // Expand merged PR cleanup group -> reveals merged card and inline archive action.
    fireEvent.click(screen.getByTestId('event-inbox-merged-group-toggle'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(3);
    const archiveBtn = screen.getByTestId('event-inbox-card-archive');
    fireEvent.click(archiveBtn);
    expect(mocks.archiveSessionsData).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('event-inbox-confirm'));
    await waitFor(() => {
      expect(mocks.archiveSessionsData).toHaveBeenCalledWith(['sess-merged'], {
        requireIdle: true,
      });
      expect(mocks.refreshWorkspace).toHaveBeenCalledWith('/repo/alpha');
    });
  });

  it('mounts standalone sessions with explicit standalone sessionContext and supports keyboard splitter resizing', async () => {
    mocks.standaloneSessions = [
      makeSession({
        sessionId: 'st-err-1',
        displayName: 'Standalone Issue',
        workspaceCwd: '',
        sourceType: 'standalone',
        hasTurnError: true,
      }),
    ];
    // Collide the outer workspace session id with the standalone card so a
    // misreported standalone live report would incorrectly suspend outer SSE.
    mocks.outerConnection.sessionId = 'st-err-1';
    mocks.outerConnection.sessionContext = undefined;

    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );

    const card = await screen.findByTestId('event-inbox-card');
    fireEvent.click(card);
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('st-err-1');
    });
    const lastMount = mocks.mountedProviders.at(-1);
    expect(lastMount?.workspaceCwd).toBeUndefined();
    expect(lastMount?.sessionContext).toEqual({ kind: 'standalone' });
    expect(mocks.suspendOuterSseCalls.at(-1)).toBe(false);

    const splitter = screen.getByTestId('event-inbox-splitter');
    expect(splitter.getAttribute('aria-valuenow')).toBe('40');
    fireEvent.keyDown(splitter, { key: 'ArrowRight' });
    expect(splitter.getAttribute('aria-valuenow')).toBe('43');
    fireEvent.keyDown(splitter, { key: 'Home' });
    expect(splitter.getAttribute('aria-valuenow')).toBe('40');
  });

  it('skips sibling events of the same session on archive, reports current-session removal failure, and resets stale workspace filter', async () => {
    const onCurrentSessionRemoved = vi.fn().mockResolvedValue(false);
    mocks.outerConnection.sessionId = 'multi-1';
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'multi-1',
        displayName: 'Multi Event Current',
        hasTurnError: true,
        prs: [
          {
            number: 20619,
            url: 'https://github.com/QwenLM/qwen-code/pull/20619',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T10:00:00.000Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
    ];
    mocks.otherSessions = [
      makeSession({
        sessionId: 'beta-err',
        displayName: 'Beta PR Attention',
        workspaceCwd: '/repo/beta',
        updatedAt: '2026-12-14T09:00:00.000Z',
        prs: [
          {
            number: 20620,
            url: 'https://github.com/QwenLM/qwen-code/pull/20620',
            state: 'open',
            activity: {
              observedAt: '2026-12-14T09:00:00.000Z',
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
    ];

    const { rerender } = render(
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces
          onOpenSession={vi.fn()}
          onCurrentSessionRemoved={onCurrentSessionRemoved}
        />
      </I18nProvider>,
    );

    const cards = await screen.findAllByTestId('event-inbox-card');
    expect(cards).toHaveLength(3);
    // Select multi-1's turn_errored card and archive it from the right pane.
    const multiErrCard = cards.find(
      (c) =>
        c.getAttribute('data-event-kind') === 'turn_errored' &&
        c.textContent?.includes('Multi Event Current'),
    )!;
    fireEvent.click(multiErrCard);
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('multi-1');
    });

    mocks.archiveSessionsData.mockResolvedValueOnce({
      archived: ['multi-1'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    fireEvent.click(screen.getByTestId('event-inbox-side-archive'));
    fireEvent.click(screen.getByTestId('event-inbox-confirm'));
    // Must skip multi-1's sibling pr_attention card and advance to beta-err.
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('beta-err');
      expect(onCurrentSessionRemoved).toHaveBeenCalledWith({
        sessionId: 'multi-1',
        workspaceCwd: '/repo/alpha',
      });
      expect(screen.getByTestId('event-inbox-side-error')).toBeTruthy();
    });

    // Filter to /repo/beta, then remove /repo/beta sessions -> filter resets to All workspaces.
    const wsSelect = screen.getByTestId(
      'event-inbox-workspace-filter',
    ) as HTMLSelectElement;
    fireEvent.change(wsSelect, { target: { value: '/repo/beta' } });
    expect(wsSelect.value).toBe('/repo/beta');

    mocks.otherSessions = [];
    rerender(
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces
          onOpenSession={vi.fn()}
          onCurrentSessionRemoved={onCurrentSessionRemoved}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(2);
    });
  });

  it('persists acknowledged event keys across remounts and wakes on PR signal changes', async () => {
    const makePrSession = (failingChecksTotal: number) =>
      makeSession({
        sessionId: 'sess-ack',
        displayName: 'PR Ack Task',
        prs: [
          {
            number: 20433,
            url: 'https://github.com/QwenLM/qwen-code/pull/20433',
            state: 'open',
            activity: { checks: 'failing', failingChecksTotal },
          },
        ],
      });
    const prSession = makePrSession(2);
    mocks.scopedSessions = [prSession];
    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    const prCard = await screen.findByTestId('event-inbox-card');
    expect(prCard.getAttribute('data-event-kind')).toBe('pr_attention');
    fireEvent.click(screen.getByTestId('event-inbox-card-ack'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    });

    const storedRaw = window.localStorage.getItem(
      'qwen-web-shell-event-inbox-acks-v1',
    );
    expect(storedRaw).not.toBeNull();
    const stored = JSON.parse(storedRaw!) as Record<
      string,
      { fingerprint: string; ackedAt: number }
    >;
    const entries = Object.entries(stored);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.[0]).toBe('/repo/alpha\0sess-ack\0pr_attention');
    expect(entries[0]?.[1].fingerprint).toBe(
      'pr:github.com/qwenlm/qwen-code#20433:failingCi:2',
    );
    expect(typeof entries[0]?.[1].ackedAt).toBe('number');

    cleanup();
    const unackedError = makeSession({
      sessionId: 'sess-err',
      displayName: 'Other Error',
      hasTurnError: true,
    });
    mocks.scopedSessions = [prSession, unackedError];
    const { rerender } = render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    await waitFor(() => {
      const cards = screen.getAllByTestId('event-inbox-card');
      expect(cards).toHaveLength(1);
      expect(cards[0]?.getAttribute('data-event-kind')).toBe('turn_errored');
    });

    mocks.scopedSessions = [makePrSession(3), unackedError];
    rerender(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    await waitFor(() => {
      const cards = screen.getAllByTestId('event-inbox-card');
      expect(cards).toHaveLength(2);
      expect(
        cards.some(
          (card) => card.getAttribute('data-event-kind') === 'pr_attention',
        ),
      ).toBe(true);
    });
  });

  it('ignores malformed persisted ack JSON on mount and overwrites it on ack', async () => {
    window.localStorage.setItem(
      'qwen-web-shell-event-inbox-acks-v1',
      '{broken-json',
    );
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'sess-corrupt',
        displayName: 'Corrupt Ack Task',
        hasTurnError: true,
      }),
    ];
    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    const card = await screen.findByTestId('event-inbox-card');
    expect(card.getAttribute('data-event-kind')).toBe('turn_errored');
    fireEvent.click(screen.getByTestId('event-inbox-card-ack'));
    await waitFor(() => {
      expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    });
    const raw = window.localStorage.getItem(
      'qwen-web-shell-event-inbox-acks-v1',
    );
    expect(raw).not.toBeNull();
    expect(Object.keys(JSON.parse(raw!))).toHaveLength(1);
  });

  it('keeps a selected non-ackable event open when acknowledging visible events', async () => {
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'perm-1',
        displayName: 'Needs Permission',
        isWaitingForPermission: true,
        updatedAt: '2026-12-14T10:05:00.000Z',
      }),
      makeSession({
        sessionId: 'err-1',
        displayName: 'Errored Task',
        hasTurnError: true,
        updatedAt: '2026-12-14T10:04:00.000Z',
      }),
    ];
    render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    const permissionCard = (
      await screen.findAllByTestId('event-inbox-card')
    ).find(
      (candidate) =>
        candidate.getAttribute('data-event-kind') === 'permission_requested',
    )!;
    fireEvent.click(permissionCard);
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('perm-1');
    });

    fireEvent.click(screen.getByTestId('event-inbox-ack-visible'));
    await waitFor(() => {
      expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    });
    expect(
      screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
    ).toBe('perm-1');
    expect(screen.getByTestId('event-inbox-side-pane')).toBeTruthy();
  });

  it('reports current-session removal after archiving clears the attachment', async () => {
    const onCurrentSessionRemoved = vi.fn().mockResolvedValue(true);
    mocks.outerConnection.sessionId = 'live-current';
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'live-current',
        displayName: 'Current Archive',
        hasTurnError: true,
      }),
    ];
    const ui = () => (
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces
          onOpenSession={vi.fn()}
          onCurrentSessionRemoved={onCurrentSessionRemoved}
        />
      </I18nProvider>
    );
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByTestId('event-inbox-card'));
    await waitFor(() => {
      expect(
        screen.getByTestId('mock-chat-pane').getAttribute('data-session-id'),
      ).toBe('live-current');
    });
    let clearedDuringRequest = false;
    mocks.archiveSessionsData.mockImplementationOnce(async () => {
      mocks.outerConnection.sessionId = undefined;
      await act(async () => {
        rerender(ui());
      });
      clearedDuringRequest = true;
      return {
        archived: ['live-current'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      };
    });

    fireEvent.click(screen.getByTestId('event-inbox-side-archive'));
    fireEvent.click(screen.getByTestId('event-inbox-confirm'));
    await waitFor(() => {
      expect(onCurrentSessionRemoved).toHaveBeenCalledWith({
        sessionId: 'live-current',
        workspaceCwd: '/repo/alpha',
      });
    });
    expect(clearedDuringRequest).toBe(true);
  });
});
