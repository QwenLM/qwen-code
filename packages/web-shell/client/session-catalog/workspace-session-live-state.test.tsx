// @vitest-environment jsdom

import { act, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionGroupCatalog,
  DaemonSessionListPage,
  DaemonWorkspaceSessionLiveState,
} from '@qwen-code/sdk/daemon';
import {
  useSessionCatalogController,
  useSessionCatalogQuery,
} from './session-catalog-hooks';
import {
  getSessionCatalogStore,
  loadSessionCatalogOnce,
  type SessionCatalogQuery,
} from './session-catalog-store';
import {
  SESSION_LIVE_STATE_ERROR_RETRY_MS,
  SESSION_LIVE_STATE_POLL_MS,
  SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
  SESSION_LIVE_STATE_STALE_AFTER_FAILURES,
  useWorkspaceSessionLiveState,
} from './workspace-session-live-state';

import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import { DaemonUnavailableError } from '../daemon/availability.js';
import { offlineDaemon } from '../daemon/availability.test-fixtures.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function liveState(
  revision: number,
  hasActivePrompt = false,
  updatedAt?: string,
): DaemonWorkspaceSessionLiveState {
  return {
    v: 1,
    catalogVersion: { generation: 'generation-a', revision },
    sessions: [
      {
        sessionId: 'session-a',
        clientCount: 1,
        hasActivePrompt,
        isWaitingForPermission: hasActivePrompt,
        isWaitingForUserQuestion: false,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      },
    ],
  };
}

function sessionPage(): DaemonSessionListPage {
  return {
    sessions: [
      {
        sessionId: 'session-a',
        workspaceCwd: '/work',
        displayName: 'Session A',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  };
}

const query: SessionCatalogQuery = {
  routeKind: 'legacy',
  workspaceCwd: '/work',
  options: { pageSize: 100, archiveState: 'active' },
};

describe('useWorkspaceSessionLiveState', () => {
  let root: Root;
  let container: HTMLDivElement;
  let listSessions: ReturnType<typeof vi.fn>;
  let getLiveState: ReturnType<typeof vi.fn>;
  let listGroups: ReturnType<typeof vi.fn>;
  let client: DaemonClient;
  let controller: ReturnType<typeof useSessionCatalogController>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-17T00:00:00.000Z'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    listSessions = vi.fn().mockResolvedValue(sessionPage());
    getLiveState = vi.fn().mockResolvedValue(liveState(1));
    listGroups = vi.fn().mockResolvedValue({
      groups: [],
      colorOptions: [],
    } satisfies DaemonSessionGroupCatalog);
    client = {
      listWorkspaceSessionsPage: listSessions,
      getWorkspaceSessionLiveState: getLiveState,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: listSessions,
        listSessionGroups: listGroups,
      })),
    } as unknown as DaemonClient;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function Probe({
    organizationEnabled = false,
    sourceType,
    pollIntervalMs,
  }: {
    organizationEnabled?: boolean;
    sourceType?: string;
    pollIntervalMs?: number;
  }) {
    const activeQuery = useMemo<SessionCatalogQuery>(
      () => ({
        ...query,
        options: { ...query.options, sourceType },
      }),
      [sourceType],
    );
    const catalog = useSessionCatalogQuery(client, activeQuery);
    controller = useSessionCatalogController(client);
    const groupCatalogs = useWorkspaceSessionLiveState(client, {
      enabled: true,
      pollIntervalMs,
      workspaceCwds: ['/work'],
      groupWorkspaceCwds: organizationEnabled ? ['/work'] : [],
    });
    const session = catalog.sessions[0];
    return (
      <span>
        {String(session?.hasActivePrompt)}:
        {String(session?.isWaitingForPermission)}:
        {groupCatalogs.get('/work')?.groups[0]?.name ?? 'no-group'}
      </span>
    );
  }

  async function renderProbe(
    organizationEnabled = false,
    sourceType?: string,
    pollIntervalMs?: number,
    availability?: ReturnType<typeof offlineDaemon>['availability'],
  ): Promise<void> {
    await act(async () => {
      root.render(
        <DaemonAvailabilityContext.Provider value={availability}>
          <Probe
            organizationEnabled={organizationEnabled}
            sourceType={sourceType}
            pollIntervalMs={pollIntervalMs}
          />
        </DaemonAvailabilityContext.Provider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('defaults to five seconds between periodic live-state requests', async () => {
    await renderProbe();
    expect(getLiveState).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(4_999));
    expect(getLiveState).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(getLiveState).toHaveBeenCalledTimes(3);
  });

  it('changes the interval without releasing state, rescanning, or overlapping an in-flight request', async () => {
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);
    let resolveLive!: (value: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLive = resolve;
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(getLiveState).toHaveBeenCalledTimes(3);

    await renderProbe(false, undefined, 10_000);
    expect(store.isWorkspaceLiveStateEnabled('/work')).toBe(true);
    expect(getLiveState).toHaveBeenCalledTimes(3);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(getLiveState).toHaveBeenCalledTimes(3);
    await act(async () => resolveLive(liveState(1, true)));
    expect(container.textContent).toBe('true:true:no-group');
    await act(async () => vi.advanceTimersByTimeAsync(9_999));
    expect(getLiveState).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(getLiveState).toHaveBeenCalledTimes(4);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);

    act(() => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(getLiveState).toHaveBeenCalledTimes(4);
    expect(store.isWorkspaceLiveStateEnabled('/work')).toBe(false);
  });

  it('refreshes immediately on a local wake even with a thirty-second interval', async () => {
    await renderProbe(false, undefined, 30_000);
    const initialRequests = getLiveState.mock.calls.length;
    await act(async () => {
      getSessionCatalogStore(client).requestWorkspaceLiveStateRefresh('/work');
    });
    expect(getLiveState.mock.calls.length).toBeGreaterThan(initialRequests);
  });

  it('retains request start time when a live-state response is delayed', async () => {
    await renderProbe();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    let resolve!: (value: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((done) => {
          resolve = done;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    clock.mockReturnValue(200);
    await act(async () => {
      resolve(liveState(1));
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(
      getSessionCatalogStore(client).getLiveSessionRequestStartedAt('/work'),
    ).toBe(100);
  });

  it('polls only live-state after the initial version-fenced catalog load', async () => {
    let active = false;
    getLiveState.mockImplementation(async () => liveState(1, active));
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;
    expect(initialCatalogRequests).toBe(1);
    expect(getLiveState).toHaveBeenCalledTimes(2);

    active = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 3);
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests);
    expect(listGroups).not.toHaveBeenCalled();
    expect(container.textContent).toBe('true:true:no-group');
  });

  it('does not rescan the catalog for prompt admission, and rate-limits unusable-watermark completions', async () => {
    const pollIntervalMs = 2_000;
    await renderProbe(false, undefined, pollIntervalMs);
    const catalogRequests = listSessions.mock.calls.length;

    act(() => controller.promptAdmitted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);

    // The live rows carry no updatedAt (old server / no running terminal
    // yet), so completions fall back to the rate-limited reconcile path:
    // one rescan per cooldown window.
    act(() => {
      controller.turnCompleted('/work', 'session-a');
      controller.turnCompleted('/work', 'session-a');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);

    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
    // Falling back must still resolve the pending completion — a leaked
    // entry would re-flag the invalidation on every poll and re-run a full
    // rescan once per cooldown window, forever.
    expect(
      getSessionCatalogStore(client).snapshotSessionActivity('/work'),
    ).toBeUndefined();
  });

  it('settles a turn completion from the live watermark without a catalog scan', async () => {
    let stamp = '2026-08-17T00:00:01.000Z';
    getLiveState.mockImplementation(async () => liveState(1, false, stamp));
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);

    stamp = '2026-08-17T00:00:05.000Z';
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:05.000Z',
    );

    // Repeated completions keep settling in place — the full catalog scan
    // stays retired for the recency path.
    stamp = '2026-08-17T00:00:07.000Z';
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:07.000Z',
    );
  });

  it('does not let an in-flight response settle a newer completion', async () => {
    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:01.000Z'),
    );
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);

    let resolveInFlight!: (state: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    // The wake-driven request snapshots the first completion, then a second
    // completion lands while that request is in flight.
    act(() => controller.turnCompleted('/work', 'session-a'));
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      resolveInFlight(liveState(1, false, '2026-08-17T00:00:02.000Z'));
      await Promise.resolve();
      await Promise.resolve();
    });

    // The stale response must leave the newer completion pending.
    expect(
      store.snapshotSessionActivity('/work')?.get('session-a'),
    ).toBeDefined();

    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:03.000Z'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  it('falls back to the rate-limited reconcile when the completed session is not loaded', async () => {
    getLiveState.mockImplementation(async () => ({
      ...liveState(1),
      sessions: [
        ...liveState(1).sessions,
        {
          sessionId: 'session-unloaded',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          updatedAt: '2026-08-17T00:00:05.000Z',
        },
      ],
    }));
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;

    // The row carries a valid watermark but is absent from the loaded
    // active page, so recency must come from a full reconcile.
    act(() => controller.turnCompleted('/work', 'session-unloaded'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
    expect(
      getSessionCatalogStore(client).snapshotSessionActivity('/work'),
    ).toBeUndefined();

    // With the completion resolved, an idle cooldown window must stay quiet
    // — no further rescan may be re-triggered by leaked pending state.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
  });

  it('falls back when the completed session is absent from the live response', async () => {
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;

    // The live response only ever lists session-a; a completion for a
    // session the daemon no longer reports live must fall back.
    act(() => controller.turnCompleted('/work', 'session-ghost'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
    expect(
      getSessionCatalogStore(client).snapshotSessionActivity('/work'),
    ).toBeUndefined();
  });

  it('keeps a completion pending across a reconcile and settles on the next poll', async () => {
    let revision = 1;
    let stamp: string | undefined = undefined;
    getLiveState.mockImplementation(async () =>
      liveState(revision, false, stamp),
    );
    await renderProbe();
    const store = getSessionCatalogStore(client);

    // A version bump past the cooldown window starts a reconcile whose
    // staged catalog fetch is held open.
    let releaseStaged!: (page: DaemonSessionListPage) => void;
    listSessions.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionListPage>((resolve) => {
          releaseStaged = resolve;
        }),
    );
    revision = 2;
    stamp = '2026-08-17T00:00:05.000Z';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });

    // The completion lands while the reconcile is in flight; its liveB read
    // must not settle it (the staged page it commits may be staler than the
    // liveB watermark).
    act(() => controller.turnCompleted('/work', 'session-a'));
    const liveReadsBeforeRelease = getLiveState.mock.calls.length;
    await act(async () => {
      releaseStaged(sessionPage());
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    });
    // The reconcile's liveB read has happened, yet the completion is still
    // pending — only a direct poll read may settle it.
    expect(getLiveState.mock.calls.length).toBeGreaterThan(
      liveReadsBeforeRelease,
    );
    expect(
      store.snapshotSessionActivity('/work')?.get('session-a'),
    ).toBeDefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:05.000Z',
    );
  });

  it('keeps a completion pending across a live-state failure and settles after recovery', async () => {
    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:01.000Z'),
    );
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);

    getLiveState.mockRejectedValueOnce(new Error('offline'));
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The failed request settles nothing; the completion waits out the
    // error backoff.
    expect(
      store.snapshotSessionActivity('/work')?.get('session-a'),
    ).toBeDefined();

    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:06.000Z'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:06.000Z',
    );
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  it('does not schedule a second catalog scan after a local session creation', async () => {
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS / 2);
    });

    act(() => controller.sessionCreated('/work', 'session-b'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS / 2);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);
  });

  it('reconciles a newly selected source through the live-state handshake', async () => {
    await renderProbe();
    expect(listSessions).toHaveBeenCalledTimes(1);

    // The new source subscription raises an interactive refresh request,
    // which wakes the loop immediately rather than waiting for a tick.
    await renderProbe(false, 'channel');
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(listSessions).toHaveBeenLastCalledWith(
      '/work',
      expect.objectContaining({ sourceType: 'channel' }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it('uses one trailing reconciliation for an A/B mismatch and publishes only the stable groups', async () => {
    const states = [liveState(1), liveState(2), liveState(2)];
    getLiveState.mockImplementation(async () => states.shift() ?? liveState(2));
    listGroups
      .mockResolvedValueOnce({
        groups: [{ id: 'old', name: 'Old', color: 'red' }],
        colorOptions: ['red'],
      })
      .mockResolvedValueOnce({
        groups: [{ id: 'new', name: 'New', color: 'blue' }],
        colorOptions: ['blue'],
      });

    await renderProbe(true);

    expect(getLiveState).toHaveBeenCalledTimes(3);
    expect(listGroups).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('false:false:New');
  });

  it('rate-limits full reconciliation during sustained catalog churn', async () => {
    let revision = 1;
    let churning = false;
    getLiveState.mockImplementation(async () =>
      liveState(churning ? ++revision : revision),
    );
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;

    churning = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);
    const catalogRequestsAfterTrailingReload = listSessions.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS - SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(
      catalogRequestsAfterTrailingReload,
    );
  });

  it('restores the cooldown after an explicit refresh meets sustained churn', async () => {
    let revision = 1;
    let churning = false;
    getLiveState.mockImplementation(async () =>
      liveState(churning ? ++revision : revision),
    );
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;

    churning = true;
    act(() => controller.invalidateWorkspace('/work'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);
  });

  it('backs off after a live-state failure without dropping the catalog', async () => {
    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await renderProbe();
    expect(container.textContent).toBe('false:undefined:no-group');
    expect(getLiveState).toHaveBeenCalledTimes(1);
    expect(listSessions).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS - SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(getLiveState).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(getLiveState.mock.calls.length).toBeGreaterThan(1);
    expect(container.textContent).toBe('false:false:no-group');
  });

  it('expires live authority during a sustained shared outage without sending requests', async () => {
    const { availability, server } = offlineDaemon();
    getLiveState.mockResolvedValue(liveState(1, true));
    try {
      await renderProbe(false, undefined, undefined, availability);
      const store = getSessionCatalogStore(client);
      const expiry =
        SESSION_LIVE_STATE_STALE_AFTER_FAILURES *
        SESSION_LIVE_STATE_ERROR_RETRY_MS;
      await act(async () => availability.check(true));
      const reads = getLiveState.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(expiry - 1));
      expect(store.hasLiveSessions('/work')).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(store.hasLiveSessions('/work')).toBe(false);
      expect(getLiveState).toHaveBeenCalledTimes(reads);
      expect(store.getSnapshot(query).page?.sessions[0].displayName).toBe(
        'Session A',
      );
      server.healthy = true;
      await act(async () => availability.check(true));
      expect(store.hasLiveSessions('/work')).toBe(true);
      server.healthy = false;
      await act(async () => availability.check(true));
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      server.healthy = true;
      await act(async () => availability.check(true));
      await act(async () => vi.advanceTimersByTimeAsync(expiry));
      expect(store.hasLiveSessions('/work')).toBe(true);
    } finally {
      availability.dispose();
    }
  });

  it('drops the retained snapshot once the channel stops answering', async () => {
    // A blip keeps the last-known state — one failed request must not disturb a
    // running turn. Sustained failure is different: retaining the snapshot lets
    // a reader vouch for a turn nobody can confirm, so a pane can show a dead
    // daemon's turn as running for the life of the tab (#9487).
    await renderProbe();
    const store = getSessionCatalogStore(client);
    expect(store.hasLiveSessions('/work')).toBe(true);

    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(true);

    getLiveState.mockRejectedValue(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_STALE_AFTER_FAILURES *
          (SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS),
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(false);

    // A poll that answers again restores the authority.
    getLiveState.mockResolvedValue(liveState(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(true);

    // Recovery must re-arm the full blip tolerance. If the streak were not
    // reset, the next single failure would still be at the threshold and drop
    // the snapshot again — authority would flap on every post-recovery blip.
    // Stay inside the error-retry window so the recovering poll cannot mask it.
    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 2);
    });
    expect(store.hasLiveSessions('/work')).toBe(true);
  });

  it('keeps a recovered snapshot when an older duplicate poller fails', async () => {
    getLiveState.mockResolvedValue(liveState(1, true));
    await act(async () => {
      root.render(
        <>
          <Probe />
          <Probe />
        </>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const store = getSessionCatalogStore(client);

    getLiveState.mockRejectedValue(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_STALE_AFTER_FAILURES *
          (SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS),
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(false);

    let resolveRecovery!: (state: DaemonWorkspaceSessionLiveState) => void;
    let rejectOlderPoll!: (error: Error) => void;
    getLiveState.mockReset();
    getLiveState
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveRecovery = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectOlderPoll = reject;
        }),
      );
    act(() => {
      vi.advanceTimersByTime(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    await act(async () => {
      resolveRecovery(liveState(1, true));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.hasLiveSessions('/work')).toBe(true);

    await act(async () => {
      rejectOlderPoll(new Error('stale poller'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.hasLiveSessions('/work')).toBe(true);
  });

  it('does not count interactive refreshes toward staleness', async () => {
    // Interactive refreshes bypass the error backoff, so they can fail seconds
    // apart. Counting them would drop the snapshot inside the very blip the
    // threshold exists to ride out — a user archiving a couple of sessions
    // during a 10s daemon restart would settle a running turn.
    await renderProbe();
    const store = getSessionCatalogStore(client);
    expect(store.hasLiveSessions('/work')).toBe(true);

    getLiveState.mockRejectedValue(new Error('offline'));
    for (
      let attempt = 0;
      attempt <= SESSION_LIVE_STATE_STALE_AFTER_FAILURES;
      attempt += 1
    ) {
      await act(async () => {
        store.invalidateWorkspace('/work', { interactive: true });
        await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
      });
    }
    expect(store.hasLiveSessions('/work')).toBe(true);
  });

  it('lets an explicit refresh bypass live-state error backoff', async () => {
    await renderProbe();
    getLiveState.mockRejectedValueOnce(new Error('offline'));

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLiveState).toHaveBeenCalledTimes(3);
    expect(listSessions).toHaveBeenCalledTimes(1);

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it('ends each failed manual refresh while a background load waits for recovery', async () => {
    await renderProbe();
    const store = getSessionCatalogStore(client);
    const refresh = () => store.refresh(query, { interactive: true });
    await act(async () => {
      getLiveState.mockRejectedValueOnce(new Error('offline'));
      await expect(refresh()).rejects.toThrow('offline');

      const background = store.refresh(query, { interactive: false });
      getLiveState
        .mockResolvedValueOnce(liveState(1))
        .mockRejectedValueOnce(new Error('offline'));
      await expect(refresh()).rejects.toThrow('offline');

      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_ERROR_RETRY_MS);
      await expect(background).resolves.toMatchObject(sessionPage());
    });
  });

  it('keeps a newer manual refresh queued when the previous attempt fails', async () => {
    await renderProbe();
    const store = getSessionCatalogStore(client);
    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      const first = store.refresh(query, { interactive: true });
      const next = store.refresh(query, { interactive: true });
      await expect(next).resolves.toMatchObject(sessionPage());
      await expect(first).resolves.toMatchObject(sessionPage());
    });
  });

  it('settles a manual refresh when a later background reconciliation fails', async () => {
    await renderProbe();
    const store = getSessionCatalogStore(client);
    const failed = vi.fn();
    getLiveState
      .mockResolvedValueOnce(liveState(1))
      .mockResolvedValueOnce(liveState(2))
      .mockResolvedValueOnce(liveState(3));
    await act(async () => {
      void store.refresh(query, { interactive: true }).catch(failed);
    });
    expect(failed).not.toHaveBeenCalled();

    const offline = new Error('offline');
    getLiveState
      .mockResolvedValueOnce(liveState(3))
      .mockRejectedValueOnce(offline);
    await act(async () => {
      const background = store.refresh(query, { interactive: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(failed).toHaveBeenCalledWith(offline);
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_ERROR_RETRY_MS);
      await expect(background).resolves.toMatchObject(sessionPage());
    });
  });

  it('keeps internal fresh loads behind live-state error backoff', async () => {
    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await renderProbe();
    const liveRequests = getLiveState.mock.calls.length;
    const catalogRequests = listSessions.mock.calls.length;

    act(() => {
      void getSessionCatalogStore(client)
        .refresh(query)
        .catch(() => undefined);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(liveRequests);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  it('preserves an explicit refresh while a live-state request is in flight', async () => {
    await renderProbe();
    let rejectInFlight!: (error: Error) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((_resolve, reject) => {
          rejectInFlight = reject;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      rejectInFlight(new Error('offline'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it('lets an explicit refresh bypass reconciliation error backoff', async () => {
    await renderProbe();
    listSessions.mockRejectedValueOnce(new Error('catalog offline'));

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSessions).toHaveBeenCalledTimes(2);

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it('keeps internal fresh loads behind reconciliation error backoff', async () => {
    await renderProbe();
    listSessions.mockRejectedValueOnce(new Error('catalog offline'));

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const catalogRequests = listSessions.mock.calls.length;

    act(() => {
      void getSessionCatalogStore(client)
        .refresh(query)
        .catch(() => undefined);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  it('lets an interactive fresh load bypass reconciliation error backoff', async () => {
    await renderProbe();
    listSessions.mockRejectedValueOnce(new Error('catalog offline'));
    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSessions).toHaveBeenCalledTimes(2);
    act(() => {
      void loadSessionCatalogOnce(client, query, {
        fresh: true,
        bypassRetry: true,
      }).catch(() => undefined);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it('preserves an explicit refresh during an in-flight live request', async () => {
    await renderProbe();
    listSessions.mockRejectedValueOnce(new Error('catalog offline'));
    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const catalogRequests = listSessions.mock.calls.length;

    let resolveInFlight!: (value: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      resolveInFlight(liveState(1));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
  });

  it('serves a late pinned subscription recorded mid-reconcile without waiting for the next periodic tick', async () => {
    // A pinned subscription that lands while a reconcile is in flight records
    // its refresh request after the poll already consumed its own request.
    // The wake is dropped because a poll is in flight, so the request must be
    // picked up by an immediate re-poll at finishPoll rather than sitting idle
    // until the next periodic tick (verify finding S1).
    getLiveState.mockImplementation(async () => liveState(1));
    // A long interval keeps a single periodic poll in the window, and the
    // first tick lands past the initial reconcile's cooldown so the poll
    // actually enters reconcile instead of being deferred.
    await renderProbe(false, undefined, 60_000);
    const store = getSessionCatalogStore(client);

    // The next periodic poll sees a new revision and enters reconcile; hold
    // the staged active-page fetch so the poll stays in flight past its
    // consumeRefreshRequest — the exact window a late subscription lands in.
    getLiveState.mockImplementation(async () => liveState(2));
    let resolveStaged!: (page: DaemonSessionListPage) => void;
    listSessions.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionListPage>((resolve) => {
          resolveStaged = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    // Subscribe a pinned page mid-reconcile. Its wake cannot start a poll
    // (one is in flight), so only the surviving store request can drive the
    // re-poll. The pinned entry has no page, so the re-poll is worth running.
    const pinnedQuery: SessionCatalogQuery = {
      routeKind: 'qualified',
      workspaceCwd: '/work',
      options: {
        pageSize: 100,
        archiveState: 'active',
        view: 'organized',
        group: 'pinned',
      },
    };
    let unsubscribe!: () => void;
    act(() => {
      unsubscribe = store.subscribe(pinnedQuery, () => undefined, {
        autoLoad: true,
      });
    });
    const pinnedCalls = () =>
      listSessions.mock.calls.filter((call) => call[0]?.group === 'pinned')
        .length;
    const pinnedBeforeResolve = pinnedCalls();

    await act(async () => {
      resolveStaged(sessionPage());
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // No periodic interval was advanced: the pinned fetch can only come from
    // the finishPoll re-poll serving the surviving request.
    expect(pinnedCalls()).toBeGreaterThan(pinnedBeforeResolve);
    unsubscribe();
  });

  it('keeps polling volatile state while catalog reconciliation is backed off', async () => {
    let revision = 1;
    let active = false;
    getLiveState.mockImplementation(async () => liveState(revision, active));
    listGroups
      .mockResolvedValueOnce({ groups: [], colorOptions: [] })
      .mockRejectedValue(new Error('groups unavailable'));
    await renderProbe(true);
    revision = 2;
    active = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    const catalogRequestsAfterFailure = listSessions.mock.calls.length;
    expect(listGroups).toHaveBeenCalledTimes(2);
    const liveRequestsAfterFailure = getLiveState.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    expect(getLiveState.mock.calls.length).toBeGreaterThan(
      liveRequestsAfterFailure,
    );
    expect(listGroups).toHaveBeenCalledTimes(2);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequestsAfterFailure);
    expect(container.textContent).toBe('true:true:no-group');
  });

  it('retries the initial catalog fallback until it commits', async () => {
    getLiveState.mockRejectedValue(new Error('live down'));
    listSessions.mockRejectedValueOnce(new Error('catalog blip'));
    await renderProbe();
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('undefined:undefined:no-group');

    // The failed fallback must not consume the one-shot latch: the next
    // live-state failure cycle retries it and the catalog renders.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('false:undefined:no-group');
  });

  it('surfaces a live-state failure as a workspace error until a later poll recovers', async () => {
    const store = getSessionCatalogStore(client);
    getLiveState.mockRejectedValueOnce(new Error('live down'));
    listSessions.mockRejectedValueOnce(new Error('catalog down'));
    await renderProbe();
    expect(store.getLiveStateError('/work')?.message).toContain('live down');

    getLiveState.mockResolvedValueOnce(liveState(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(store.getLiveStateError('/work')).toBeUndefined();
  });

  it('rate-limits sustained lifecycle invalidations to one reconcile per window', async () => {
    const pollIntervalMs = 2_000;
    await renderProbe(false, undefined, pollIntervalMs);
    const initialCatalogRequests = listSessions.mock.calls.length;

    // A single local change still reconciles immediately.
    act(() => controller.sessionCreated('/work', 'session-b'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);

    // Sustained invalidations inside the cooldown window coalesce instead
    // of one full catalog rescan per event.
    act(() => {
      controller.sessionCreated('/work', 'session-c');
      controller.renamed('/work', 'session-b', 'Renamed');
      controller.promptAdmissionUncertain('/work');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs * 3);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);
  });

  it('reconciles when the catalog generation changes at the same revision', async () => {
    await renderProbe();
    expect(listSessions).toHaveBeenCalledTimes(1);

    getLiveState.mockImplementation(async () => ({
      ...liveState(1),
      catalogVersion: { generation: 'generation-b', revision: 1 },
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it('pauses polling while hidden and polls immediately on visibility return', async () => {
    await renderProbe();
    const liveCallsAfterMount = getLiveState.mock.calls.length;

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 3);
    });
    expect(getLiveState).toHaveBeenCalledTimes(liveCallsAfterMount);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLiveState.mock.calls.length).toBeGreaterThan(liveCallsAfterMount);
  });

  it('applies the promptAdmitted optimistic patch immediately in live mode', async () => {
    await renderProbe();
    expect(container.textContent).toBe('false:false:no-group');

    // The optimistic patch must apply synchronously — the sidebar's active
    // indicator cannot wait for the next live-state poll.
    act(() => controller.promptAdmitted('/work', 'session-a'));
    expect(container.textContent).toBe('true:false:no-group');
  });

  it('does not hot-loop when a staged commit is persistently refused', async () => {
    const pollIntervalMs = 2_000;
    await renderProbe(false, undefined, pollIntervalMs);
    const initialCatalogRequests = listSessions.mock.calls.length;

    // Every staged fetch bumps the revision mid-flight, so every commit
    // misses its fence. The give-up path must clear the request flags —
    // otherwise an interactive refresh spins a full reconcile every tick.
    listSessions.mockImplementation(async () => {
      controller.invalidateWorkspace('/work');
      return sessionPage();
    });
    act(() => controller.refreshQueries([query]));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const callsAfterGiveUp = listSessions.mock.calls.length;
    expect(callsAfterGiveUp).toBeGreaterThan(initialCatalogRequests);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs * 4);
    });
    // One invalidation-gated retry per cooldown window at most — without
    // the fix every 2s tick re-runs two catalog fetches.
    expect(listSessions.mock.calls.length).toBeLessThanOrEqual(
      callsAfterGiveUp + 2,
    );
  });

  it('stays inert when disabled', async () => {
    function DisabledProbe() {
      useWorkspaceSessionLiveState(client, {
        enabled: false,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: [],
      });
      return null;
    }
    await act(async () => {
      root.render(<DisabledProbe />);
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 3);
    });
    expect(getLiveState).not.toHaveBeenCalled();
    expect(listSessions).not.toHaveBeenCalled();
  });

  describe('batched multi-workspace live-state polling', () => {
    function batchSnapshot(
      cwd: string,
      revision: number,
      hasActivePrompt = false,
    ) {
      return {
        workspace: cwd,
        workspaceId: `ws-${cwd}`,
        cwd,
        ...liveState(revision, hasActivePrompt),
      };
    }

    it('sends one batched POST /sessions/live-state per periodic interval across multiple workspaces and updates catalog live state', async () => {
      const cwds = ['/work/a', '/work/b', '/work/c'];
      let activeOnB = false;
      const getSessionsLiveState = vi.fn().mockImplementation(async (req) => ({
        workspaces: req.workspaces.map((cwd: string) =>
          batchSnapshot(cwd, 1, cwd === '/work/b' ? activeOnB : false),
        ),
      }));
      const batchClient = {
        ...client,
        getSessionsLiveState,
        workspaceByCwd: vi.fn((cwd: string) => ({
          listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
            sessions: [
              {
                sessionId: 'session-a',
                workspaceCwd: cwd,
                displayName: 'Session A',
                clientCount: 0,
                hasActivePrompt: false,
              },
            ],
          }),
          listSessionGroups: listGroups,
        })),
      } as unknown as DaemonClient;

      const queryB: SessionCatalogQuery = {
        routeKind: 'qualified',
        workspaceCwd: '/work/b',
        options: { pageSize: 100, archiveState: 'active' },
      };
      let latestActive = false;

      function MultiProbe() {
        const snap = useSessionCatalogQuery(batchClient, queryB);
        useWorkspaceSessionLiveState(batchClient, {
          enabled: true,
          batchEnabled: true,
          workspaceCwds: cwds,
          groupWorkspaceCwds: [],
        });
        latestActive = snap.sessions[0]?.hasActivePrompt ?? false;
        return <div>{String(latestActive)}</div>;
      }

      await act(async () => {
        root.render(<MultiProbe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
      expect(getSessionsLiveState).toHaveBeenCalledWith({ workspaces: cwds });
      expect(latestActive).toBe(false);
      const singleCallsAfterMount = getLiveState.mock.calls.length;

      // Steady-state periodic polls must use a single batch POST and zero per-workspace GETs,
      // and apply updated live state into SessionCatalogStore.
      activeOnB = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
      });
      expect(getSessionsLiveState).toHaveBeenCalledTimes(2);
      expect(getLiveState).toHaveBeenCalledTimes(singleCallsAfterMount);
      expect(latestActive).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
      });
      expect(getSessionsLiveState).toHaveBeenCalledTimes(3);
      expect(getLiveState).toHaveBeenCalledTimes(singleCallsAfterMount);
    });

    it('chunks batches past 20 workspaces and uses single GET for a 1-workspace tail', async () => {
      const cwds = Array.from(
        { length: 21 },
        (_, i) => `/work/ws-${String(i + 1).padStart(2, '0')}`,
      );
      const getSessionsLiveState = vi.fn().mockImplementation(async (req) => ({
        workspaces: req.workspaces.map((cwd: string) => batchSnapshot(cwd, 1)),
      }));
      const batchClient = {
        ...client,
        getSessionsLiveState,
      } as unknown as DaemonClient;

      function ManyProbe() {
        useWorkspaceSessionLiveState(batchClient, {
          enabled: true,
          batchEnabled: true,
          workspaceCwds: cwds,
          groupWorkspaceCwds: [],
        });
        return null;
      }

      await act(async () => {
        root.render(<ManyProbe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
      expect(getSessionsLiveState.mock.calls[0]?.[0]).toEqual({
        workspaces: cwds.slice(0, 20),
      });
      expect(getLiveState).toHaveBeenCalledWith(cwds[20]);
    });

    it('falls back to single GET for a batch member returning 413 live_state_response_too_large without disabling batching', async () => {
      const cwds = ['/work/a', '/work/huge'];
      const getSessionsLiveState = vi.fn().mockImplementation(async (req) => ({
        workspaces: req.workspaces.map((cwd: string) =>
          cwd === '/work/huge'
            ? {
                workspace: cwd,
                workspaceId: 'ws-huge',
                cwd,
                error: {
                  code: 'live_state_response_too_large',
                  message: 'Member exceeds 512 KiB batch cap.',
                  status: 413,
                },
              }
            : batchSnapshot(cwd, 1),
        ),
      }));
      const batchClient = {
        ...client,
        getSessionsLiveState,
      } as unknown as DaemonClient;

      function OversizedMemberProbe() {
        useWorkspaceSessionLiveState(batchClient, {
          enabled: true,
          batchEnabled: true,
          workspaceCwds: cwds,
          groupWorkspaceCwds: [],
        });
        return null;
      }

      await act(async () => {
        root.render(<OversizedMemberProbe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
      expect(getLiveState).toHaveBeenCalledWith('/work/huge');

      const singleCallsAfterMount = getLiveState.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
      });
      // Next tick still batches both workspaces and falls back only for /work/huge.
      expect(getSessionsLiveState).toHaveBeenCalledTimes(2);
      expect(getLiveState).toHaveBeenCalledTimes(singleCallsAfterMount + 1);
      expect(getLiveState).toHaveBeenLastCalledWith('/work/huge');
    });

    it('isolates per-member batch errors so healthy workspaces keep polling while the failing one backs off', async () => {
      const cwds = ['/work/a', '/work/b', '/work/c'];
      const getSessionsLiveState = vi.fn().mockImplementation(async (req) => ({
        workspaces: req.workspaces.map((cwd: string) =>
          cwd === '/work/b'
            ? {
                workspace: cwd,
                workspaceId: 'ws-b',
                cwd,
                error: {
                  code: 'workspace_runtime_unavailable',
                  message: 'Workspace runtime is not active.',
                  status: 503,
                },
              }
            : batchSnapshot(cwd, 1),
        ),
      }));
      const batchClient = {
        ...client,
        getSessionsLiveState,
      } as unknown as DaemonClient;

      function PartialFailureProbe() {
        useWorkspaceSessionLiveState(batchClient, {
          enabled: true,
          batchEnabled: true,
          workspaceCwds: cwds,
          groupWorkspaceCwds: [],
        });
        return null;
      }

      await act(async () => {
        root.render(<PartialFailureProbe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
      expect(getSessionsLiveState).toHaveBeenLastCalledWith({
        workspaces: cwds,
      });

      // Next 5s tick skips /work/b while it is in 30s error backoff, still batching /work/a and /work/c.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
      });
      expect(getSessionsLiveState).toHaveBeenCalledTimes(2);
      expect(getSessionsLiveState).toHaveBeenLastCalledWith({
        workspaces: ['/work/a', '/work/c'],
      });

      // Once the 30s error retry window elapses (5s already elapsed above), /work/b rejoins the batch.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          SESSION_LIVE_STATE_ERROR_RETRY_MS - SESSION_LIVE_STATE_POLL_MS,
        );
      });
      expect(getSessionsLiveState).toHaveBeenLastCalledWith({
        workspaces: cwds,
      });
    });

    it('falls back to per-workspace GET when POST /sessions/live-state returns 404', async () => {
      const cwds = ['/work/a', '/work/b'];
      const notFound = Object.assign(new Error('Not Found'), { status: 404 });
      const getSessionsLiveState = vi.fn().mockRejectedValue(notFound);
      const batchClient = {
        ...client,
        getSessionsLiveState,
      } as unknown as DaemonClient;

      function FallbackProbe() {
        useWorkspaceSessionLiveState(batchClient, {
          enabled: true,
          batchEnabled: true,
          workspaceCwds: cwds,
          groupWorkspaceCwds: [],
        });
        return null;
      }

      await act(async () => {
        root.render(<FallbackProbe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Batch attempted once, immediately fell back to per-workspace GET.
      expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
      expect(getLiveState).toHaveBeenCalledWith('/work/a');
      expect(getLiveState).toHaveBeenCalledWith('/work/b');

      const singleCallsAfterFallback = getLiveState.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
      });
      // Subsequent ticks stay on single-workspace GET without re-hitting 404.
      expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
      expect(getLiveState).toHaveBeenCalledTimes(singleCallsAfterFallback + 2);
    });

    it('keeps per-workspace GET when batchEnabled is false', async () => {
      const cwds = ['/work/a', '/work/b'];
      const getSessionsLiveState = vi.fn();
      const batchClient = {
        ...client,
        getSessionsLiveState,
      } as unknown as DaemonClient;

      function LegacyProbe() {
        useWorkspaceSessionLiveState(batchClient, {
          enabled: true,
          batchEnabled: false,
          workspaceCwds: cwds,
          groupWorkspaceCwds: [],
        });
        return null;
      }

      await act(async () => {
        root.render(<LegacyProbe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getSessionsLiveState).not.toHaveBeenCalled();
      expect(getLiveState).toHaveBeenCalledWith('/work/a');
      expect(getLiveState).toHaveBeenCalledWith('/work/b');
    });

    it('invokes onCatalogVersionChange only after an accepted catalogVersion changes, not on initial load or steady ticks', async () => {
      vi.useFakeTimers();
      let revision = 1;
      const getLiveState = vi.fn(async () => liveState(revision));
      const client = {
        getWorkspaceSessionLiveState: getLiveState,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
        workspaceByCwd: vi.fn(() => ({
          listWorkspaceSessionsPage: vi
            .fn()
            .mockResolvedValue({ sessions: [] }),
          listSessionGroups: vi.fn().mockResolvedValue({
            groups: [],
            colorOptions: [],
          }),
        })),
      } as unknown as DaemonClient;
      const onCatalogVersionChange = vi.fn();

      function Probe() {
        useWorkspaceSessionLiveState(client, {
          enabled: true,
          workspaceCwds: ['/work/a'],
          groupWorkspaceCwds: [],
          onCatalogVersionChange,
        });
        return null;
      }

      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onCatalogVersionChange).not.toHaveBeenCalled();

      // Steady tick with same revision does not notify.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(onCatalogVersionChange).not.toHaveBeenCalled();

      // Advancing revision triggers reconcile and notifies once with the workspace cwd.
      revision = 2;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(onCatalogVersionChange).toHaveBeenCalledTimes(1);
      expect(onCatalogVersionChange).toHaveBeenCalledWith('/work/a');

      // Subsequent steady ticks do not fire again.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(onCatalogVersionChange).toHaveBeenCalledTimes(1);
    });

    it('invokes onCatalogVersionChange when volatile live session state changes with an unchanged catalogVersion, but ignores clientCount-only churn', async () => {
      vi.useFakeTimers();
      let liveSessions: DaemonWorkspaceSessionLiveState['sessions'] = [
        {
          sessionId: 's1',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          updatedAt: '2026-10-20T10:00:00Z',
          recencyAt: '2026-10-20T10:00:00Z',
        },
      ];
      const getLiveState = vi.fn(async () => ({
        v: 1 as const,
        catalogVersion: { generation: 'generation-a', revision: 1 },
        sessions: liveSessions,
      }));
      const client = {
        getWorkspaceSessionLiveState: getLiveState,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
        workspaceByCwd: vi.fn(() => ({
          listWorkspaceSessionsPage: vi
            .fn()
            .mockResolvedValue({ sessions: [] }),
          listSessionGroups: vi.fn().mockResolvedValue({
            groups: [],
            colorOptions: [],
          }),
        })),
      } as unknown as DaemonClient;
      const onCatalogVersionChange = vi.fn();

      function Probe() {
        useWorkspaceSessionLiveState(client, {
          enabled: true,
          workspaceCwds: ['/work/a'],
          groupWorkspaceCwds: [],
          onCatalogVersionChange,
        });
        return null;
      }

      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onCatalogVersionChange).not.toHaveBeenCalled();

      // clientCount-only change must NOT wake RecentSessions.
      liveSessions = [{ ...liveSessions[0]!, clientCount: 3 }];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(onCatalogVersionChange).not.toHaveBeenCalled();

      // Starting a prompt (without bumping catalogVersion) must notify once.
      liveSessions = [
        {
          ...liveSessions[0]!,
          hasActivePrompt: true,
          recencyAt: '2026-10-20T10:05:00Z',
        },
      ];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(onCatalogVersionChange).toHaveBeenCalledTimes(1);
      expect(onCatalogVersionChange).toHaveBeenCalledWith('/work/a');

      // Steady while still running does not re-notify.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(onCatalogVersionChange).toHaveBeenCalledTimes(1);

      // Entering permission wait notifies once.
      liveSessions = [{ ...liveSessions[0]!, isWaitingForPermission: true }];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(onCatalogVersionChange).toHaveBeenCalledTimes(2);
    });

    it('guards volatile live-state notifications on reconcile failure against disposal and daemon outage, while still notifying when active', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        let revision = 1;
        let hasActivePrompt = false;
        let holdLiveB = false;
        let rejectLiveB: ((err: Error) => void) | undefined;

        const makeClient = () => {
          let callInTick = 0;
          return {
            getWorkspaceSessionLiveState: vi.fn(() => {
              callInTick += 1;
              if (holdLiveB && callInTick === 2) {
                return new Promise<DaemonWorkspaceSessionLiveState>(
                  (_resolve, reject) => {
                    rejectLiveB = reject;
                  },
                );
              }
              return Promise.resolve({
                v: 1 as const,
                catalogVersion: { generation: 'gen-a', revision },
                sessions: [
                  {
                    sessionId: 's1',
                    clientCount: 1,
                    hasActivePrompt,
                    isWaitingForPermission: false,
                    isWaitingForUserQuestion: false,
                    updatedAt: '2026-10-20T10:00:00Z',
                  },
                ],
              });
            }),
            listWorkspaceSessionsPage: vi
              .fn()
              .mockResolvedValue({ sessions: [] }),
            workspaceByCwd: vi.fn(() => ({
              listWorkspaceSessionsPage: vi
                .fn()
                .mockResolvedValue({ sessions: [] }),
              listSessionGroups: vi.fn().mockResolvedValue({
                groups: [],
                colorOptions: [],
              }),
            })),
            resetTick: () => {
              callInTick = 0;
            },
          };
        };

        const clientA = makeClient();
        const clientB = makeClient();
        const onCatalogVersionChange = vi.fn();

        function Probe({ activeClient }: { activeClient: DaemonClient }) {
          useWorkspaceSessionLiveState(activeClient, {
            enabled: true,
            workspaceCwds: ['/work/a'],
            groupWorkspaceCwds: [],
            onCatalogVersionChange,
          });
          return null;
        }

        // 1. Prime initial reconcile on clientA
        await act(async () => {
          root.render(
            <Probe activeClient={clientA as unknown as DaemonClient} />,
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(onCatalogVersionChange).not.toHaveBeenCalled();

        // 2. Wait past the 10s reconcile cooldown while idle, then mutate BOTH
        //    revision and liveDigest on a single 5s poll tick so it enters reconcile
        //    immediately and holds on liveB. Switch to clientB (disposing clientA)
        //    before rejecting clientA's liveB: must NOT fire onCatalogVersionChange.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(onCatalogVersionChange).not.toHaveBeenCalled();

        clientA.resetTick();
        holdLiveB = true;
        revision = 2;
        hasActivePrompt = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(rejectLiveB).toBeDefined();
        const rejectClientA = rejectLiveB!;
        rejectLiveB = undefined;
        holdLiveB = false;

        await act(async () => {
          root.render(
            <Probe activeClient={clientB as unknown as DaemonClient} />,
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        await act(async () => {
          rejectClientA(new Error('transport closed'));
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(onCatalogVersionChange).not.toHaveBeenCalled();

        // 3. On live clientB, wait past cooldown while idle, then enter reconcile
        //    and reject with DaemonUnavailableError: must NOT notify.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(onCatalogVersionChange).not.toHaveBeenCalled();

        clientB.resetTick();
        holdLiveB = true;
        revision = 3;
        hasActivePrompt = false;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(rejectLiveB).toBeDefined();
        const rejectOutage = rejectLiveB!;
        rejectLiveB = undefined;
        await act(async () => {
          rejectOutage(new DaemonUnavailableError());
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(onCatalogVersionChange).not.toHaveBeenCalled();

        // 4. Positive control: wait past cooldown while idle (matching clientB's
        //    retained digest), then enter reconcile with a volatile change and
        //    reject with a 500 error: MUST still notify once.
        holdLiveB = false;
        revision = 2;
        hasActivePrompt = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(onCatalogVersionChange).not.toHaveBeenCalled();

        clientB.resetTick();
        holdLiveB = true;
        revision = 4;
        hasActivePrompt = false;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(rejectLiveB).toBeDefined();
        const reject500 = rejectLiveB!;
        rejectLiveB = undefined;
        await act(async () => {
          reject500(Object.assign(new Error('server error'), { status: 500 }));
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(onCatalogVersionChange).toHaveBeenCalledTimes(1);
        expect(onCatalogVersionChange).toHaveBeenCalledWith('/work/a');
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
