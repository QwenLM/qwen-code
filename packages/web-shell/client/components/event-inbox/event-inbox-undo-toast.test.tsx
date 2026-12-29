// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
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
import type { SendPromptOptions } from '@qwen-code/web-shell/daemon-react-sdk';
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
  viewportWidth: 1280,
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
  decideInboxCase: vi.fn(),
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
  sendPrompt: vi.fn(async (_text: string, options: SendPromptOptions) => {
    options.onAdmitted?.({ promptId: 'prompt-77' });
  }),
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
  useSettings: () => ({ status: undefined, settings: [] }),
  useSession: () => ({
    actions: mockActions,
    promptStatus: 'idle',
    connection: {
      status: 'connected',
      sessionId: 'inner',
      workspaceCwd: '/repo/alpha',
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
            width: mocks.viewportWidth,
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
  mocks.viewportWidth = 1280;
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

  it('shows a 5s undo toast for Done & Next, card Done, and bulk Done, restoring ackMap and side-pane selection', () => {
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

  function setupFailingPr() {
    const nowIso = new Date().toISOString();
    mocks.scopedSessions = [
      makeSummary({
        sessionId: 'inner',
        updatedAt: nowIso,
        displayName: 'PR failing CI',
        hasTurnError: false,
        prs: [
          {
            number: 77,
            url: 'https://github.com/org/repo/pull/77',
            state: 'open',
            activity: {
              observedAt: nowIso,
              commentsObservedAt: nowIso,
              headSha: 'a'.repeat(40),
              checks: 'failing',
              failingChecksTotal: 1,
            },
          },
        ],
      }),
    ];
    mockClient.decideInboxCase.mockClear();
    mockClient.listInboxCases.mockClear();
  }

  it.each([
    [390, 'fix', 'send'],
    [390, 'triple-fix', 'playbook-send'],
    [1280, 'fix', 'send'],
    [1280, 'triple-fix', 'playbook-send'],
  ] as const)(
    'syncs the inbox at %i px after %s succeeds',
    async (width, action, confirm) => {
      setupFailingPr();
      mocks.viewportWidth = width;
      mockActions.sendPrompt.mockClear();
      const pending = {
        id: 'case-77',
        workspaceId: 'ws-a',
        correlationKey: JSON.stringify([
          'ws-a',
          'pr',
          'github.com/org/repo',
          77,
        ]),
        revision: 1,
        state: 'pending',
      };
      mockClient.getInboxAgentStatus.mockResolvedValue({ mode: 'assist' });
      mockClient.listInboxCases.mockImplementation(async (query) => ({
        items:
          query?.correlationKey === pending.correlationKey ? [pending] : [],
      }));
      mockClient.decideInboxCase.mockResolvedValue({
        ...pending,
        revision: 2,
        state: 'cancelled',
      });
      renderPanel();
      fireEvent.click(screen.getByTestId('event-inbox-card'));
      fireEvent.click(screen.getByTestId(`event-inbox-pr-${action}`));
      await act(async () => {
        fireEvent.click(screen.getByTestId(`event-inbox-pr-${confirm}`));
      });
      expect(mockActions.sendPrompt).toHaveBeenCalledOnce();
      expect(mockClient.decideInboxCase).toHaveBeenCalledExactlyOnceWith(
        pending.id,
        { choice: 'cancel', revision: 1, expectedHead: 'a'.repeat(40) },
      );
      expect(Object.values(readInboxAckMap())).toMatchObject([
        {
          fingerprint: `pr:github.com/org/repo#77:failingCi:1:${'a'.repeat(40)}`,
        },
      ]);
      expect(screen.queryByTestId('event-inbox-card')).toBeNull();
    },
  );

  it('keeps local Done and Undo separate from cancelling daemon PR cases', async () => {
    setupFailingPr();
    renderPanel();
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    const baselineListCalls = mockClient.listInboxCases.mock.calls.length;

    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(readInboxAckMap()).toEqual({});
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    expect(mockClient.listInboxCases.mock.calls.length).toBe(baselineListCalls);
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(readInboxAckMap()).toEqual({});
    expect(mockClient.listInboxCases.mock.calls.length).toBe(baselineListCalls);
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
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

  it('restores selection only when the user has not navigated after the action', () => {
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
      makeSummary({
        sessionId: 'sess-3',
        displayName: 'Third Error',
        updatedAt: '2026-12-22T09:30:00.000Z',
      }),
    ];

    renderPanel();
    fireEvent.click(screen.getAllByTestId('event-inbox-card')[0]!);
    fireEvent.click(screen.getByTestId('event-inbox-done-and-next'));
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );
    const thirdCard = screen
      .getAllByTestId('event-inbox-card')
      .find((el) => el.textContent?.includes('Third Error'));
    expect(thirdCard).toBeTruthy();
    fireEvent.click(thirdCard!);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Third Error',
    );

    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(3);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Third Error',
    );
    expect(readInboxAckMap()).toEqual({});
  });

  it('does not restore selection when the user leaves and returns to the same card', () => {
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
      makeSummary({
        sessionId: 'sess-3',
        displayName: 'Third Error',
        updatedAt: '2026-12-22T09:30:00.000Z',
      }),
    ];

    renderPanel();
    fireEvent.click(screen.getAllByTestId('event-inbox-card')[0]!);
    fireEvent.click(screen.getByTestId('event-inbox-done-and-next'));
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );

    const findCard = (label: string) =>
      screen
        .getAllByTestId('event-inbox-card')
        .find((el) => el.textContent?.includes(label));
    fireEvent.click(findCard('Third Error')!);
    fireEvent.click(findCard('Second Error')!);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );

    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(3);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );
  });

  it('dismisses an active undo toast when clearing resolved acknowledgements', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-clear', displayName: 'Clear Me' }),
    ];

    renderPanel();
    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-tab-resolved'));
    fireEvent.click(screen.getByTestId('event-inbox-clear'));
    expect(screen.queryByTestId('event-inbox-undo-toast')).toBeNull();
    expect(readInboxAckMap()).toEqual({});
  });

  it('hides the undo toast while the embedded Inbox Agent view is open', async () => {
    let resolveAgent!: (value: { models: []; messages: [] }) => void;
    const agentPromise = new Promise<{ models: []; messages: [] }>(
      (resolve) => {
        resolveAgent = resolve;
      },
    );
    mockClient.getInboxAgent.mockReturnValue(agentPromise);
    mockClient.getInboxAgentStatus.mockResolvedValue({ mode: 'assist' });
    mockClient.getInboxAgentSettings.mockResolvedValue({
      settings: { mode: 'assist' },
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [] });
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-agent', displayName: 'Agent Card' }),
    ];

    renderPanel();
    await waitFor(
      () => expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1),
      { timeout: 3000 },
    );
    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    await act(async () => {
      resolveAgent({ models: [], messages: [] });
      await agentPromise;
    });
    await waitFor(
      () =>
        expect(
          screen.queryByRole('region', { name: 'Inbox Agent' }) ??
            screen.queryByRole('button', { name: 'Inbox Agent' }),
        ).toBeTruthy(),
      { timeout: 3000 },
    );
    if (!screen.queryByRole('region', { name: 'Inbox Agent' })) {
      fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    }
    await waitFor(
      () =>
        expect(
          screen.queryByRole('region', { name: 'Inbox Agent' }),
        ).toBeTruthy(),
      { timeout: 3000 },
    );
    expect(screen.queryByTestId('event-inbox-undo-toast')).toBeNull();
  });

  it('does not extend the five-second undo window when leaving the narrow overlay', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
    mocks.viewportWidth = 390;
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
    expect(
      screen.getByTestId('event-inbox-workbench').getAttribute('data-layout'),
    ).toBe('narrow');
    fireEvent.click(screen.getAllByTestId('event-inbox-card')[0]!);
    expect(screen.getByTestId('event-inbox-narrow-overlay')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-done-and-next'));
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    fireEvent.click(screen.getByTestId('event-inbox-side-back'));
    expect(screen.queryByTestId('event-inbox-narrow-overlay')).toBeNull();
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByTestId('event-inbox-undo-toast')).toBeNull();
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ' });
    expect(Object.keys(readInboxAckMap())).toHaveLength(1);
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
  });
});

function toastEntry(id: number, onUndo: () => void) {
  return {
    id,
    message: 'Marked done',
    onUndo,
    expiresAt: Date.now() + INBOX_UNDO_TOAST_DURATION_MS,
  };
}

describe('InboxUndoToast keyboard guards', () => {
  it('schedules only the remaining deadline after remounting', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    const entry = {
      id: 9,
      message: 'Marked done',
      onUndo,
      expiresAt: baseNow + INBOX_UNDO_TOAST_DURATION_MS,
    };
    const first = render(
      <I18nProvider language="en">
        <InboxUndoToast entry={entry} onDismiss={onDismiss} />
      </I18nProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    first.unmount();
    render(
      <I18nProvider language="en">
        <InboxUndoToast entry={entry} onDismiss={onDismiss} />
      </I18nProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledWith(9);
  });

  it('renders nothing when the stored deadline has already passed', () => {
    const onDismiss = vi.fn();
    const entry = {
      id: 7,
      message: 'Marked done',
      onUndo: vi.fn(),
      expiresAt: Date.now() - 1,
    };
    render(
      <I18nProvider language="en">
        <InboxUndoToast entry={entry} onDismiss={onDismiss} />
      </I18nProvider>,
    );
    expect(screen.queryByTestId('event-inbox-undo-toast')).toBeNull();
    expect(onDismiss).toHaveBeenCalledWith(7);
  });

  it('ignores undo after the deadline even when the dismiss timer has not run', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    const entry = {
      id: 11,
      message: 'Marked done',
      onUndo,
      expiresAt: baseNow + INBOX_UNDO_TOAST_DURATION_MS,
    };
    render(
      <I18nProvider language="en">
        <InboxUndoToast entry={entry} onDismiss={onDismiss} />
      </I18nProvider>,
    );

    // A throttled timer or a forward clock jump can leave the entry mounted
    // past its absolute deadline without a re-render or dismiss callback.
    vi.setSystemTime(baseNow + INBOX_UNDO_TOAST_DURATION_MS + 1);
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ' });
    expect(onUndo).not.toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledWith(11);

    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(onUndo).not.toHaveBeenCalled();
  });

  it('blocks Z inside terminal, dialog, menu, and listbox targets while allowing plain targets', () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    const sandbox = document.createElement('div');
    document.body.appendChild(sandbox);
    try {
      render(
        <I18nProvider language="en">
          <InboxUndoToast entry={toastEntry(1, onUndo)} onDismiss={onDismiss} />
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
              entry={toastEntry(2, onUndo)}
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

  it('prefers the logical key over the physical code on alternate layouts', () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxUndoToast entry={toastEntry(3, onUndo)} onDismiss={onDismiss} />
      </I18nProvider>,
    );

    // QWERTZ: the key labeled Y reports key='y' with physical code='KeyZ'.
    fireEvent.keyDown(window, { key: 'y', code: 'KeyZ', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'y', code: 'KeyZ' });
    expect(onUndo).not.toHaveBeenCalled();
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    // QWERTZ: the key labeled Z reports key='z' with physical code='KeyY'.
    fireEvent.keyDown(window, { key: 'z', code: 'KeyY' });
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it('ignores modified, repeated, or composing Z keydowns', () => {
    const onUndo = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxUndoToast entry={toastEntry(4, onUndo)} onDismiss={vi.fn()} />
      </I18nProvider>,
    );

    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', shiftKey: true });
    fireEvent.keyDown(window, { key: 'Z', code: 'KeyZ', shiftKey: true });
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', altKey: true });
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', repeat: true });
    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', isComposing: true });
    expect(onUndo).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it('exposes status semantics and accessible action names', () => {
    render(
      <I18nProvider language="en">
        <InboxUndoToast entry={toastEntry(5, vi.fn())} onDismiss={vi.fn()} />
      </I18nProvider>,
    );

    const toast = screen.getByTestId('event-inbox-undo-toast');
    expect(toast.getAttribute('role')).toBe('status');
    expect(toast.getAttribute('aria-live')).toBe('polite');
    const undo = screen.getByTestId('event-inbox-undo');
    expect(undo.textContent).toContain('Undo');
    expect(undo.getAttribute('title')).toBe('Undo (Z)');
    expect(
      screen.getByTestId('event-inbox-undo-dismiss').getAttribute('aria-label'),
    ).toBe('Dismiss notice');
  });
});

describe('EventInboxPanel module CSS', () => {
  it('renders the undo toast in a dedicated flow row and keeps coarse-pointer targets at 44px', () => {
    const css = readFileSync(
      resolve(
        process.cwd(),
        'client/components/event-inbox/EventInboxPanel.module.css',
      ),
      'utf8',
    );
    expect(css).toMatch(/\.undoToastRegion\s*\{[^}]*flex-shrink:\s*0/);
    expect(css).not.toMatch(/\.undoToastRegion\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(
      /\.leftScrollRegion\s*\{[^}]*flex:\s*1 1 auto[^}]*overflow-y:\s*auto/,
    );
    const coarse = css.slice(css.indexOf('@media (pointer: coarse)'));
    expect(coarse).toMatch(/\.undoToast button\s*\{[^}]*min-height:\s*44px/);
    expect(coarse).toMatch(/\.undoToast button\s*\{[^}]*min-width:\s*44px/);
    const sidePaneCss = readFileSync(
      resolve(
        process.cwd(),
        'client/components/event-inbox/EventInboxSidePane.module.css',
      ),
      'utf8',
    );
    expect(sidePaneCss).toMatch(
      /\.bodyNarrow \[data-testid='chat-pane'\]\s*\{[^}]*overflow-y:\s*auto/,
    );
    expect(sidePaneCss).toMatch(
      /\.headerNarrow \.metaRow\s*\{[^}]*max-height:\s*44px[^}]*overflow-y:\s*auto/,
    );
    expect(sidePaneCss).toMatch(
      /\.headerNarrow \.contextBar\s*\{[^}]*flex-direction:\s*column/,
    );
    expect(sidePaneCss).toMatch(
      /\.headerNarrow \.contextLeft\s*\{[^}]*overflow-x:\s*auto/,
    );
    expect(sidePaneCss).toMatch(
      /\.headerNarrow \.contextOps\s*\{[^}]*overflow-x:\s*auto/,
    );
  });
});
