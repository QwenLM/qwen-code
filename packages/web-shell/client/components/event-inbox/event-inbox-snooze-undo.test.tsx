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
  renderHook,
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
  DaemonClient,
  DaemonSessionSummary,
  DaemonStatusReportIssue,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, getTranslator } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  getSessionIdentity,
  type SessionCard,
} from '../overview/overview-model';
import {
  deriveEventInboxAttentionCount,
  useEventInboxAttentionCount,
} from './event-inbox-attention';
import {
  countEventInboxTabs,
  createInitialEventInboxEngineState,
  makeEventInboxId,
  readInboxAckMap,
  reconcileEventInbox,
  selectTabItems,
  writeInboxAckMap,
} from './event-inbox-model';
import {
  MAX_SNOOZE_TIMER_DELAY_MS,
  SNOOZE_STORAGE_KEY,
  readInboxSnoozeMap,
  writeInboxSnoozeMap,
  type EventInboxSnoozeMap,
} from './event-inbox-snooze';
import { InboxSnoozeMenu, InboxSnoozeTriggerButton } from './InboxSnoozeMenu';
import { INBOX_UNDO_TOAST_DURATION_MS } from './InboxUndoToast';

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
      features: ['session_live_state', 'session_live_state_batch'],
    },
  },
}));

const mockClient = {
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

function makeCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 'sess-1',
    label: 'Alpha Session',
    status: 'error',
    updatedAt: '2026-12-22T09:00:00.000Z',
    isCurrent: false,
    workspaceCwd: '/repo/alpha',
    hasActivePrompt: false,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: true,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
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

function setDocumentVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

beforeAll(() => {
  ensureTestStorage();
});

beforeEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
  writeInboxAckMap({});
  writeInboxSnoozeMap({});
  mocks.scopedSessions = [];
  mocks.statusReport = { issues: [] };
  mocks.reloadStatus.mockClear();
  mocks.reloadScoped.mockClear();
  mocks.reloadOther.mockClear();
  mocks.refreshWorkspace.mockClear();
  setDocumentVisibility('visible');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  writeInboxAckMap({});
  writeInboxSnoozeMap({});
});

describe('event-inbox snooze reconciliation and attention badge', () => {
  it('hides snoozed items from inbox/all, sorts snoozed soonest-first, and auto-resolves disappeared items', () => {
    const now = 1_700_000_000_000;
    const cardA = makeCard({ sessionId: 'a', label: 'A' });
    const cardB = makeCard({ sessionId: 'b', label: 'B' });
    const idA = makeEventInboxId(getSessionIdentity(cardA), 'turn_errored');
    const idB = makeEventInboxId(getSessionIdentity(cardB), 'turn_errored');
    const snoozeMap: EventInboxSnoozeMap = {
      [idA]: { snoozeUntil: now + 7_200_000, snoozedAt: now },
      [idB]: { snoozeUntil: now + 3_600_000, snoozedAt: now },
    };

    const snoozedState = reconcileEventInbox(
      createInitialEventInboxEngineState(),
      { cards: [cardA, cardB], ackMap: {}, snoozeMap, now },
    );
    expect(countEventInboxTabs(snoozedState)).toEqual({
      inbox: 0,
      all: 0,
      snoozed: 2,
      resolved: 0,
    });
    expect(selectTabItems(snoozedState, 'snoozed').map((i) => i.id)).toEqual([
      idB,
      idA,
    ]);

    // Card B resolves while snoozed -> auto_resolved; Card A expires -> returns to inbox.
    const woken = reconcileEventInbox(snoozedState, {
      cards: [
        cardA,
        makeCard({ sessionId: 'b', status: 'idle', isLive: false }),
      ],
      ackMap: {},
      snoozeMap,
      now: now + 7_200_001,
    });
    expect(selectTabItems(woken, 'inbox').map((i) => i.id)).toEqual([idA]);
    expect(selectTabItems(woken, 'snoozed')).toHaveLength(0);
    expect(woken.resolvedItems[0]?.item.id).toBe(idB);
    expect(woken.resolvedItems[0]?.reason).toBe('auto_resolved');
  });

  it('excludes snoozed signals from attention count and wakes via timer or visibilitychange', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);

    const permSession = {
      sessionId: 'perm-1',
      workspaceCwd: '/repo/alpha',
      isWaitingForPermission: true,
      isWaitingForUserQuestion: false,
    };
    const errSession = {
      sessionId: 'err-1',
      workspaceCwd: '/repo/alpha',
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
      hasTurnError: true,
      updatedAt: '2026-12-22T09:00:00.000Z',
    };
    const issue: DaemonStatusReportIssue = {
      code: 'disk_low',
      severity: 'error',
      message: 'Low disk',
      section: 'runtime',
    };

    const permId = makeEventInboxId(
      getSessionIdentity(permSession),
      'permission_requested',
    );
    const errId = makeEventInboxId(
      getSessionIdentity(errSession),
      'turn_errored',
    );
    const issueId = makeEventInboxId(
      'daemon-issue:disk_low:runtime',
      'daemon_issue',
    );
    const snoozeMap: EventInboxSnoozeMap = {
      [permId]: { snoozeUntil: baseNow + 60_000, snoozedAt: baseNow },
      [errId]: { snoozeUntil: baseNow + 60_000, snoozedAt: baseNow },
      [issueId]: { snoozeUntil: baseNow + 60_000, snoozedAt: baseNow },
    };

    expect(
      deriveEventInboxAttentionCount({
        sessions: [permSession, errSession],
        daemonIssues: [issue],
        ackMap: {},
        snoozeMap,
        now: baseNow,
      }),
    ).toBe(0);
    expect(
      deriveEventInboxAttentionCount({
        sessions: [permSession, errSession],
        daemonIssues: [issue],
        ackMap: {},
        snoozeMap,
        now: baseNow + 60_000,
      }),
    ).toBe(3);

    // Hook wakes up on timer expiry.
    const client = {} as DaemonClient;
    const summary = makeSummary({ sessionId: 'err-1', hasTurnError: true });
    const hookSnoozeId = makeEventInboxId(
      getSessionIdentity({
        sessionId: summary.sessionId,
        workspaceCwd: summary.workspaceCwd!,
      }),
      'turn_errored',
    );
    writeInboxSnoozeMap(
      { [hookSnoozeId]: { snoozeUntil: baseNow + 30_000, snoozedAt: baseNow } },
      baseNow,
    );

    const { result } = renderHook(() =>
      useEventInboxAttentionCount({
        client,
        enabled: true,
        workspaceCwds: ['/repo/alpha'],
        sessions: [summary],
        daemonIssues: [],
        prWatchNeedsHumanCount: 0,
      }),
    );
    expect(result.current).toBe(0);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(result.current).toBe(1);

    // Hook also wakes up when returning to foreground after sleep.
    const nextBase = Date.now();
    act(() => {
      writeInboxSnoozeMap(
        {
          [hookSnoozeId]: {
            snoozeUntil: nextBase + 120_000,
            snoozedAt: nextBase,
          },
        },
        nextBase,
      );
    });
    expect(result.current).toBe(0);
    setDocumentVisibility('hidden');
    vi.setSystemTime(nextBase + 125_000);
    setDocumentVisibility('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current).toBe(1);
  });
});

describe('InboxSnoozeMenu ref forwarding, portal root, and custom validation', () => {
  it('forwards refs for React 18/19 Radix asChild and portals content into useWebShellPortalRoot', () => {
    expect(InboxSnoozeTriggerButton).toHaveProperty(
      '$$typeof',
      Symbol.for('react.forward_ref'),
    );
    const ref = React.createRef<HTMLButtonElement>();
    const { unmount } = render(
      <InboxSnoozeTriggerButton ref={ref} label="Snooze" />,
    );
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);
    unmount();

    const portalHost = document.createElement('div');
    document.body.appendChild(portalHost);
    const onSnooze = vi.fn();
    try {
      render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalHost}>
            <InboxSnoozeMenu onSnooze={onSnooze} testId="snooze-btn" />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByTestId('snooze-btn'));
      const popover = screen.getByTestId('event-inbox-snooze-popover');
      expect(portalHost.contains(popover)).toBe(true);

      // Custom picker rejects past date and submits future date.
      fireEvent.click(screen.getByTestId('event-inbox-snooze-custom-toggle'));
      const input = screen.getByTestId('event-inbox-snooze-custom-input');
      fireEvent.change(input, { target: { value: '2020-01-01T08:00' } });
      fireEvent.click(screen.getByTestId('event-inbox-snooze-custom-apply'));
      expect(
        screen.getByTestId('event-inbox-snooze-custom-error').textContent,
      ).toContain('Choose a future date and time.');
      expect(onSnooze).not.toHaveBeenCalled();

      const future = new Date(Date.now() + 2 * 86_400_000);
      const pad = (n: number) => String(n).padStart(2, '0');
      const futureVal = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(future.getHours())}:${pad(future.getMinutes())}`;
      fireEvent.change(input, { target: { value: futureVal } });
      fireEvent.click(screen.getByTestId('event-inbox-snooze-custom-apply'));
      expect(onSnooze).toHaveBeenCalledTimes(1);
    } finally {
      portalHost.remove();
    }
  });
});

describe('EventInboxPanel snooze & undo toast workflows', () => {
  function renderPanel() {
    return render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
  }

  it('snoozes via preset, displays Snoozed tab with remaining time, wakes via Unsnooze, and auto-wakes on timer/visibility', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-a', displayName: 'Session A' }),
    ];

    renderPanel();
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    expect(screen.queryByTestId('event-inbox-tab-snoozed')).toBeNull();

    // Snooze for 1 hour from card quick action.
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));

    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    expect(screen.getByTestId('event-inbox-tab-snoozed').textContent).toContain(
      '1',
    );
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    // Switch to Snoozed tab and verify badge + one-click wake.
    fireEvent.click(screen.getByTestId('event-inbox-tab-snoozed'));
    expect(
      screen.getByTestId('event-inbox-snooze-badge').textContent,
    ).toContain('1h left');
    fireEvent.click(screen.getByTestId('event-inbox-card-unsnooze'));
    expect(screen.getByTestId('event-inbox-tab-inbox').textContent).toContain(
      '1',
    );

    // Undo unsnooze puts it back into Snoozed tab.
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getByTestId('event-inbox-tab-snoozed').textContent).toContain(
      '1',
    );

    // Advance 1 hour -> auto-wakes back into Inbox and cleans localStorage.
    act(() => {
      vi.advanceTimersByTime(60 * 60 * 1000);
    });
    expect(screen.getByTestId('event-inbox-tab-inbox').textContent).toContain(
      '1',
    );
    expect(readInboxSnoozeMap(Date.now())).toEqual({});

    // Snooze again, sleep past deadline, wake on visibilitychange.
    fireEvent.click(screen.getByTestId('event-inbox-tab-inbox'));
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);

    setDocumentVisibility('hidden');
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    setDocumentVisibility('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
  });

  it('shows 5s undo toast for Done & Next, bulk Done, and Snooze, restoring ackMap/snoozeMap and exact focus', () => {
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

    // Select first card, click Done & Next -> advances focus to second card.
    fireEvent.click(cards[0]!);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'First Error',
    );
    fireEvent.click(screen.getByTestId('event-inbox-done-and-next'));
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);

    // Click Undo -> restores First Error AND restores side-pane focus to First Error.
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(2);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'First Error',
    );
    expect(readInboxAckMap()).toEqual({});

    // Snooze First Error from side pane -> advances focus to Second Error; Undo restores focus.
    fireEvent.click(screen.getByTestId('event-inbox-side-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'Second Error',
    );
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(2);
    expect(screen.getByTestId('event-inbox-side-title').textContent).toContain(
      'First Error',
    );
    expect(readInboxSnoozeMap(Date.now())).toEqual({});

    // Bulk Done -> Undo restores all visible items; toast auto-dismisses after 5s.
    fireEvent.click(screen.getByTestId('event-inbox-ack-visible'));
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    expect(screen.getByTestId('event-inbox-undo-toast').textContent).toContain(
      'Marked 2 done',
    );
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(2);

    // Auto-dismiss after 5s.
    fireEvent.click(screen.getAllByTestId('event-inbox-card-ack')[0]!);
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(INBOX_UNDO_TOAST_DURATION_MS);
    });
    expect(screen.queryByTestId('event-inbox-undo-toast')).toBeNull();
  });

  it('supports keyboard undo (Z / Ctrl+Z) outside inputs and avoids clobbering consecutive actions or reschedules', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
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

    // Consecutive acks: Ack Item One, then Ack Item Two -> pressing Z in search input is ignored,
    // pressing Z outside inputs rolls back ONLY Item Two (latest action), keeping Item One acked.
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

    // Snooze Item Two for 1 hour, then reschedule to Tomorrow 9:00 -> Ctrl+Z rolls back to 1-hour snooze.
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    const firstUntil = Object.values(readInboxSnoozeMap(Date.now()))[0]!
      .snoozeUntil;

    fireEvent.click(screen.getByTestId('event-inbox-tab-snoozed'));
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(
      screen.getByTestId('event-inbox-snooze-preset-tomorrow_morning'),
    );
    const secondUntil = Object.values(readInboxSnoozeMap(Date.now()))[0]!
      .snoozeUntil;
    expect(secondUntil).toBeGreaterThan(firstUntil);

    fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(Object.values(readInboxSnoozeMap(Date.now()))[0]?.snoozeUntil).toBe(
      firstUntil,
    );
  });

  it('keeps active snooze undo working even when an unrelated snooze expires before undo is clicked', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    const expiringId = makeEventInboxId(
      getSessionIdentity({
        sessionId: 'sess-old',
        workspaceCwd: '/repo/alpha',
      }),
      'turn_errored',
    );
    writeInboxSnoozeMap(
      { [expiringId]: { snoozeUntil: baseNow + 2_000, snoozedAt: baseNow } },
      baseNow,
    );
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-old', displayName: 'Expiring Item' }),
      makeSummary({ sessionId: 'sess-new', displayName: 'Fresh Item' }),
    ];

    renderPanel();
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);

    // 2s later the older item wakes up (pruning snoozeMap); Undo for Fresh Item must still work at t=2s.
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('event-inbox-undo'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(2);
  });

  it('chains clamped 24h timers to auto-wake snoozes longer than 24 hours', () => {
    vi.useFakeTimers();
    const baseNow = new Date(2026, 11, 22, 10, 0, 0, 0).getTime();
    vi.setSystemTime(baseNow);
    const id = makeEventInboxId(
      getSessionIdentity({
        sessionId: 'sess-long',
        workspaceCwd: '/repo/alpha',
      }),
      'turn_errored',
    );
    writeInboxSnoozeMap(
      {
        [id]: {
          snoozeUntil: baseNow + 36 * 60 * 60 * 1000,
          snoozedAt: baseNow,
        },
      },
      baseNow,
    );
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-long', displayName: 'Long Snooze' }),
    ];
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');

    renderPanel();
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    expect(
      setTimeoutSpy.mock.calls.some(
        ([, delay]) => delay === MAX_SNOOZE_TIMER_DELAY_MS,
      ),
    ).toBe(true);

    // First 24h clamped tick fires; item is still snoozed with 12h remaining.
    act(() => {
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    });
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    expect(
      setTimeoutSpy.mock.calls.some(
        ([, delay]) => delay === 12 * 60 * 60 * 1000,
      ),
    ).toBe(true);

    // Chained second timer wakes the item right at 36h.
    act(() => {
      vi.advanceTimersByTime(12 * 60 * 60 * 1000);
    });
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
  });

  it('refreshes remaining snooze duration every minute while parked on Snoozed tab', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-a', displayName: 'Session A' }),
    ];

    renderPanel();
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    fireEvent.click(screen.getByTestId('event-inbox-tab-snoozed'));
    expect(
      screen.getByTestId('event-inbox-snooze-badge').textContent,
    ).toContain('1h left');

    act(() => {
      vi.advanceTimersByTime(59 * 60_000);
    });
    expect(
      screen.getByTestId('event-inbox-snooze-badge').textContent,
    ).toContain('1m left');
  });

  it('shows side pane snoozed badge and Wake now button for the selected snoozed card', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-side', displayName: 'Side Snooze' }),
    ];

    renderPanel();
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    fireEvent.click(screen.getByTestId('event-inbox-tab-snoozed'));
    fireEvent.click(screen.getByTestId('event-inbox-card'));

    expect(
      screen.getByTestId('event-inbox-side-snooze-badge').textContent,
    ).toContain('1h left');
    fireEvent.click(screen.getByTestId('event-inbox-side-unsnooze'));
    expect(screen.getByTestId('event-inbox-tab-snoozed').textContent).toContain(
      '0',
    );
    fireEvent.click(screen.getByTestId('event-inbox-tab-inbox'));
    expect(screen.getAllByTestId('event-inbox-card')).toHaveLength(1);
    expect(screen.queryByTestId('event-inbox-snooze-badge')).toBeNull();
  });

  it('restores a snoozed card back to Snoozed with its original deadline when undoing Done & Next', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-restore', displayName: 'Restore Snooze' }),
    ];

    renderPanel();
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    const snoozedId = Object.keys(readInboxSnoozeMap(baseNow))[0]!;
    const originalUntil = readInboxSnoozeMap(baseNow)[snoozedId]!.snoozeUntil;

    fireEvent.click(screen.getByTestId('event-inbox-tab-snoozed'));
    fireEvent.click(screen.getByTestId('event-inbox-card'));
    fireEvent.click(screen.getByTestId('event-inbox-done-and-next'));
    expect(screen.queryAllByTestId('event-inbox-card')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('event-inbox-undo'));

    expect(screen.getByTestId('event-inbox-tab-snoozed').textContent).toContain(
      '1',
    );
    expect(readInboxSnoozeMap(baseNow)[snoozedId]?.snoozeUntil).toBe(
      originalUntil,
    );
  });

  it('keeps snooze undo working after a cross-tab storage rewrite leaves the entry unchanged', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-22T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);
    mocks.scopedSessions = [
      makeSummary({ sessionId: 'sess-sync', displayName: 'Storage Sync' }),
    ];

    renderPanel();
    fireEvent.click(screen.getByTestId('event-inbox-card-snooze'));
    fireEvent.click(screen.getByTestId('event-inbox-snooze-preset-in_1_hour'));
    const snoozedId = Object.keys(readInboxSnoozeMap(baseNow))[0]!;
    expect(screen.getByTestId('event-inbox-undo-toast')).toBeTruthy();

    act(() => {
      writeInboxSnoozeMap(
        {
          ...readInboxSnoozeMap(baseNow),
          unrelated: {
            snoozeUntil: baseNow + 2 * 60 * 60_000,
            snoozedAt: baseNow,
          },
        },
        baseNow,
      );
      window.dispatchEvent(
        new StorageEvent('storage', { key: SNOOZE_STORAGE_KEY }),
      );
    });
    fireEvent.click(screen.getByTestId('event-inbox-undo'));

    expect(readInboxSnoozeMap(baseNow)[snoozedId]).toBeUndefined();
    expect(screen.getByTestId('event-inbox-tab-inbox').textContent).toContain(
      '1',
    );
  });
});
