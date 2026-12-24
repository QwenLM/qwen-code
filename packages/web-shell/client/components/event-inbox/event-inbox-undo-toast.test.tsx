// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonStatusReportIssue,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { readInboxAckMap, writeInboxAckMap } from './event-inbox-model';
import { InboxUndoToast, INBOX_UNDO_TOAST_DURATION_MS } from './InboxUndoToast';

const mocks = vi.hoisted(() => ({
  scopedSessions: [] as DaemonSessionSummary[],
  statusReport: { issues: [] as DaemonStatusReportIssue[] },
  reloadStatus: vi.fn(),
  reloadScoped: vi.fn(),
  reloadOther: vi.fn(),
  refreshWorkspace: vi.fn(),
  outerConnection: {
    status: 'connected' as const,
    sessionId: 'outer-sess',
    workspaceCwd: '/repo/alpha',
    clientId: 'outer-client-1',
    sessionContext: undefined as { kind: 'standalone' } | undefined,
    capabilities: {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'ws-a', cwd: '/repo/alpha', primary: true, trusted: true },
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
}));

const mockClient = {
  getInboxAgent: vi.fn().mockResolvedValue(undefined),
  getInboxAgentSettings: vi.fn(),
  getInboxAgentStatus: vi.fn(),
  listInboxCases: vi.fn(),
  analyzeInbox: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  closeSession: vi.fn().mockResolvedValue(undefined),
  archiveSessionsData: vi.fn().mockResolvedValue({
    archived: [],
    alreadyArchived: [],
    notFound: [],
    errors: [],
  }),
  workspaceByCwd: () => ({
    archiveSessionsData: vi.fn(),
  }),
  archiveStandaloneSessions: vi.fn().mockResolvedValue({
    archived: [],
    alreadyArchived: [],
    notFound: [],
    errors: [],
  }),
  detachSession: vi.fn().mockResolvedValue(undefined),
  listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
  getSessionsLiveState: vi.fn(),
};

const mockActions = {
  restoreWorktreeSession: vi.fn(),
  cancel: vi.fn(),
  releaseSession: vi.fn(),
};
const mockCatalogController = { refreshWorkspace: mocks.refreshWorkspace };
const mockLiveStateCoverage = { isEnabled: () => true };
const mockAvailabilityController = {
  getSnapshot: () => 'available' as const,
};
const emptyOtherSessions: DaemonSessionSummary[] = [];
const emptyNotReadyCwds: string[] = [];

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.outerConnection,
  useWorkspace: () => ({
    capabilities: mocks.outerConnection.capabilities,
    client: mockClient,
  }),
  useActions: () => mockActions,
  useStatusReport: () => ({
    report: mocks.statusReport,
    loading: false,
    reload: mocks.reloadStatus,
  }),
  useSession: () => ({
    connection: {
      status: 'connected',
      sessionId: 'inner',
      sessionArchived: false,
    },
  }),
  DaemonSessionProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mock-session-provider">{children}</div>
  ),
}));

vi.mock('../../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => 'available',
  useDaemonAvailabilityController: () => mockAvailabilityController,
}));

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: () => {},
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    sessions: mocks.scopedSessions,
    stale: false,
    loading: false,
    error: null,
    reload: mocks.reloadScoped,
  }),
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: emptyOtherSessions,
    notReadyCwds: emptyNotReadyCwds,
    reload: mocks.reloadOther,
  }),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => mockCatalogController,
  useWorkspaceLiveStateCoverage: () => mockLiveStateCoverage,
}));

vi.mock('../ChatPane', () => ({
  ChatPane: ({ sessionId, title }: { sessionId?: string; title?: string }) => (
    <div data-testid="mock-chat-pane" data-session-id={sessionId}>
      {title ?? sessionId}
    </div>
  ),
}));

import { EventInboxPanel } from './EventInboxPanel';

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
            width: 1280,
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

function ensureTestStorage() {
  if (typeof window.localStorage?.getItem === 'function') return;
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  });
}

function makeSummary(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-1',
    displayName: 'Alpha Session',
    workspaceCwd: '/repo/alpha',
    updatedAt: '2026-12-22T09:00:00.000Z',
    hasActivePrompt: false,
    hasTurnError: true,
    ...overrides,
  };
}

beforeAll(() => {
  ensureTestStorage();
});

beforeEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
  writeInboxAckMap({});
  mocks.scopedSessions = [];
  mocks.statusReport = { issues: [] };
  mocks.reloadStatus.mockClear();
  mocks.reloadScoped.mockClear();
  mocks.reloadOther.mockClear();
  mocks.refreshWorkspace.mockClear();
  mockClient.listInboxCases.mockResolvedValue({ items: [] });
  mockClient.getInboxAgentStatus.mockResolvedValue({ mode: 'off' });
  mockClient.getInboxAgentSettings.mockResolvedValue({
    settings: { mode: 'off' },
  });
  mockClient.getInboxAgent.mockResolvedValue(undefined);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  writeInboxAckMap({});
});

describe('EventInboxPanel unified undo toast', () => {
  function renderPanel() {
    return render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
  }

  it('shows a 5s undo toast for Done & Next, card Done, and bulk Done, restoring ackMap and exact focus', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    mocks.scopedSessions = [
      makeSummary({
        sessionId: 'sess-1',
        displayName: 'First Error',
        updatedAt: '2026-12-22T09:50:00.000Z',
      }),
      makeSummary({
        sessionId: 'sess-2',
        displayName: 'Second Error',
        updatedAt: '2026-12-22T09:40:00.000Z',
      }),
    ];

    renderPanel();
    const cards = screen.getAllByTestId('event-inbox-card');
    expect(cards).toHaveLength(2);

    fireEvent.click(cards[0]!);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'First Error',
    );
    fireEvent.click(screen.getByTestId('event-inbox-done-and-next'));
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(2);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'First Error',
    );
    expect(readInboxAckMap()).toEqual({});

    fireEvent.click(screen.getByTestId('event-inbox-ack-visible'));
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    expect(screen.getByTestId('event-inbox-undo-toast').textContent).toContain(
      'Marked 2 done',
    );
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(2);

    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(INBOX_UNDO_TOAST_DURATION_MS);
    });
    expect(screen.queryByTestId('event-inbox-undo-toast')).toBeNull();
  });

  it('supports Z outside inputs and avoids clobbering consecutive actions', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    mocks.scopedSessions = [
      makeSummary({
        sessionId: 'sess-1',
        displayName: 'Item One',
        updatedAt: '2026-12-22T09:50:00.000Z',
      }),
      makeSummary({
        sessionId: 'sess-2',
        displayName: 'Item Two',
        updatedAt: '2026-12-22T09:40:00.000Z',
      }),
    ];

    renderPanel();
    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);

    const searchInput = screen.getByTestId('event-inbox-search');
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: 'z', code: 'KeyZ' });
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    searchInput.blur();
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ' });
    const remainingCards = screen.getAllByTestId('event-inbox-card');
    expect(remainingCards).toHaveLength(1);
    expect(remainingCards[0]?.textContent).toContain('Item Two');
  });

  it('restoring a resolved card dismisses an active undo toast and restores the item', () => {
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-restore', displayName: 'Restore Me' }),
    ];
    renderPanel();
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    fireEvent.click(screen.getByTestId('event-inbox-tab-resolved'));
    expect(screen.getByTestId('event-inbox-restore')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-restore'));
    expect(screen.queryByTestId('event-inbox-undo-toast')).toBeNull();
    expect(readInboxAckMap()).toEqual({});
    fireEvent.click(screen.getByTestId('event-inbox-tab-inbox'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
  });
});

describe('InboxUndoToast keyboard guards', () => {
  it('blocks Z inside terminal, dialog, menu, and listbox targets while allowing plain targets', () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    const sandbox = document.createElement('div');
    document.body.appendChild(sandbox);
    try {
      render(
        <I18nProvider language="en">
          <InboxUndoToast
            entry={{ id: 1, message: 'Marked done', onUndo }}
            onDismiss={onDismiss}
          />
        </I18nProvider>,
      );

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      const xtermTarget = document.createElement('span');
      xterm.appendChild(xtermTarget);
      sandbox.appendChild(xterm);
      fireEvent.keyDown(xtermTarget, { key: 'z', code: 'KeyZ' });
      expect(onUndo).not.toHaveBeenCalled();

      for (const role of ['dialog', 'menu', 'listbox']) {
        const container = document.createElement('div');
        container.setAttribute('role', role);
        const target = document.createElement(
          role === 'dialog' ? 'button' : 'div',
        );
        container.appendChild(target);
        sandbox.appendChild(container);
        fireEvent.keyDown(target, { key: 'z', code: 'KeyZ' });
        expect(onUndo).not.toHaveBeenCalled();
      }

      const plain = document.createElement('div');
      sandbox.appendChild(plain);
      fireEvent.keyDown(plain, { key: 'z', code: 'KeyZ' });
      expect(onUndo).toHaveBeenCalledTimes(1);
    } finally {
      sandbox.remove();
    }
  });

  it('blocks Z while a floating overlay is open and undoes once it closes', () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    const portalHost = document.createElement('div');
    document.body.appendChild(portalHost);
    const overlay = document.createElement('div');
    overlay.setAttribute('data-slot', 'popover-content');
    overlay.setAttribute('data-state', 'open');
    document.body.appendChild(overlay);
    try {
      render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalHost}>
            <InboxUndoToast
              entry={{ id: 2, message: 'Marked done', onUndo }}
              onDismiss={onDismiss}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );

      const target = document.createElement('div');
      document.body.appendChild(target);
      fireEvent.keyDown(target, { key: 'z', code: 'KeyZ' });
      expect(onUndo).not.toHaveBeenCalled();
      target.remove();

      overlay.remove();
      fireEvent.keyDown(window, { key: 'z', code: 'KeyZ' });
      expect(onUndo).toHaveBeenCalledTimes(1);
    } finally {
      overlay.remove();
      portalHost.remove();
    }
  });
});
