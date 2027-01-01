// @vitest-environment jsdom

import { StrictMode, useMemo } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
} from '@qwen-code/sdk/daemon';
import type { SessionCatalogQuery } from './session-catalog-store';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';
import {
  SESSION_CATALOG_ERROR_RETRY_MS,
  SESSION_CATALOG_TRAILING_REFRESH_MS,
  getSessionCatalogStore,
} from './session-catalog-store';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const mocks = vi.hoisted(() => ({
  workspace: {
    client: undefined as unknown,
    workspaceCwd: '/primary',
    capabilities: undefined as
      | {
          features?: readonly string[];
          workspaces?: readonly { cwd: string; trusted: boolean }[];
        }
      | undefined,
    actions: {
      deleteSession: vi.fn(),
      deleteSessions: vi.fn(),
      archiveSession: vi.fn(),
      unarchiveSession: vi.fn(),
    },
  },
  useSessions: vi.fn(() => ({
    deleteSession: vi.fn(),
    deleteSessions: vi.fn(),
    archiveSession: vi.fn(),
    unarchiveSession: vi.fn(),
    exportSession: vi.fn(),
    loadSession: vi.fn(),
    resumeSession: vi.fn(),
    newSession: vi.fn(),
    releaseSession: vi.fn(),
  })),
  setDaemonActivePrompt: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => ({
    setDaemonActivePrompt: mocks.setDaemonActivePrompt,
  }),
  useSessions: mocks.useSessions,
  useWorkspace: () => mocks.workspace,
}));

const {
  useSessionCatalogQuery,
  useSessionCatalogQueries,
  useSessionCatalogController,
  useSessionActivePromptState,
  useDaemonActivePromptBridge,
  useWorkspaceLiveStateCoverage,
  useWebShellSessions,
} = await import('./session-catalog-hooks');

let root: Root;
let container: HTMLDivElement;
let legacy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  legacy = vi.fn();
  mocks.setDaemonActivePrompt.mockReset();
  mocks.workspace.actions.deleteSession.mockReset();
  mocks.workspace.actions.deleteSessions.mockReset();
  mocks.workspace.actions.archiveSession.mockReset();
  mocks.workspace.actions.unarchiveSession.mockReset();
  mocks.workspace.capabilities = undefined;
  mocks.workspace.client = {
    listWorkspaceSessionsPage: legacy,
    workspaceByCwd: vi.fn(() => ({
      listWorkspaceSessionsPage: vi.fn(),
    })),
  } as unknown as DaemonClient;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function QueryProbe({ id }: { id: string }) {
  const query = useMemo<SessionCatalogQuery>(
    () => ({
      routeKind: 'legacy',
      workspaceCwd: '/work',
      options: { pageSize: 25, archiveState: 'active' },
    }),
    [],
  );
  const result = useSessionCatalogQuery(
    mocks.workspace.client as DaemonClient,
    query,
    { autoLoad: true },
  );
  return <span data-testid={id}>{result.sessions[0]?.sessionId}</span>;
}

describe('session catalog hooks', () => {
  it('shares one request across StrictMode consumers and remounts', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    act(() => {
      root.render(
        <StrictMode>
          <QueryProbe id="first" />
          <QueryProbe id="second" />
        </StrictMode>,
      );
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    await act(async () => {
      response.resolve({ sessions: [{ sessionId: 'shared' }] });
      await response.promise;
    });
    expect(container.textContent).toBe('sharedshared');

    act(() => root.unmount());
    root = createRoot(container);
    act(() => {
      root.render(
        <StrictMode>
          <QueryProbe id="remounted" />
        </StrictMode>,
      );
    });
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('shared');
  });

  it('provides the legacy Web Shell facade without dropping page metadata', async () => {
    legacy.mockResolvedValue({
      sessions: [{ sessionId: 'primary' }],
      nextCursor: 'next',
      liveMergeFailed: true,
      truncated: true,
    } satisfies DaemonSessionListPage);

    function FacadeProbe() {
      const result = useWebShellSessions({
        autoLoad: true,
        pageSize: 25,
        archiveState: 'active',
        groupByParent: true,
        sourceType: 'default',
      });
      return (
        <span>
          {result.sessions[0]?.sessionId}:{result.nextCursor}:
          {String(result.liveMergeFailed)}:{String(result.truncated)}
        </span>
      );
    }

    await act(async () => {
      root.render(<FacadeProbe />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(legacy).toHaveBeenCalledWith('/primary', {
      pageSize: 25,
      archiveState: 'active',
      groupByParent: true,
      sourceType: 'default',
    });
    expect(container.textContent).toBe('primary:next:true:true');
  });

  it('resolves the qualified workspace route when capabilities advertise it', async () => {
    const qualified = vi.fn().mockResolvedValue({
      sessions: [{ sessionId: 'qualified-session' }],
    } satisfies DaemonSessionListPage);
    const workspaceByCwd = vi.fn(() => ({
      listWorkspaceSessionsPage: qualified,
    }));
    mocks.workspace.client = {
      listWorkspaceSessionsPage: legacy,
      workspaceByCwd,
    } as unknown as DaemonClient;
    mocks.workspace.capabilities = {
      features: ['workspace_qualified_rest_core'],
      workspaces: [{ cwd: '/primary', trusted: true }],
    };

    function FacadeProbe() {
      const result = useWebShellSessions({ autoLoad: true, pageSize: 25 });
      return <span>{result.sessions[0]?.sessionId}</span>;
    }

    await act(async () => {
      root.render(<FacadeProbe />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(legacy).not.toHaveBeenCalled();
    expect(workspaceByCwd).toHaveBeenCalledWith('/primary');
    expect(qualified).toHaveBeenCalledWith({ pageSize: 25 });
    expect(container.textContent).toBe('qualified-session');
  });

  it('runs mutations directly and performs only the Store resynchronization', async () => {
    legacy.mockResolvedValue({ sessions: [{ sessionId: 'primary' }] });
    mocks.workspace.actions.deleteSession.mockResolvedValue(true);
    let facade: ReturnType<typeof useWebShellSessions> | undefined;
    const invalidateDeleted = vi.fn();
    const captureSessionDeletion = vi.fn(() => invalidateDeleted);

    function FacadeProbe() {
      facade = useWebShellSessions({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render(
        <McpAppGeneratedUiOwnerContext.Provider
          value={{
            scopeId: 'primary-scope',
            workspaceCwd: '/another-workspace',
            invalidate: vi.fn(),
            captureSessionDeletion,
            subscribeInvalidation: () => () => undefined,
          }}
        >
          <FacadeProbe />
        </McpAppGeneratedUiOwnerContext.Provider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(invalidateDeleted).not.toHaveBeenCalled();

    await act(async () => {
      await facade!.deleteSession('primary');
    });

    expect(mocks.workspace.actions.deleteSession).toHaveBeenCalledWith(
      'primary',
    );
    expect(
      mocks.useSessions.mock.results.at(-1)?.value.deleteSession,
    ).not.toHaveBeenCalled();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(captureSessionDeletion).toHaveBeenCalledWith('/primary');
    expect(captureSessionDeletion.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.workspace.actions.deleteSession.mock.invocationCallOrder[0]!,
    );
    expect(invalidateDeleted).toHaveBeenCalledExactlyOnceWith(['primary']);

    invalidateDeleted.mockClear();
    mocks.workspace.actions.deleteSession.mockResolvedValue(false);
    await act(async () => {
      await facade!.deleteSession('failed');
    });
    expect(invalidateDeleted).not.toHaveBeenCalled();

    mocks.workspace.actions.deleteSessions.mockResolvedValue({
      removed: ['removed'],
      notFound: ['missing'],
      errors: [{ sessionId: 'failed', error: 'busy' }],
    });
    await act(async () => {
      await facade!.deleteSessions(['removed', 'missing', 'failed']);
    });
    expect(invalidateDeleted).toHaveBeenCalledExactlyOnceWith([
      'removed',
      'missing',
    ]);

    invalidateDeleted.mockClear();
    mocks.workspace.actions.deleteSessions.mockRejectedValue(
      new Error('offline'),
    );
    await act(async () => {
      await expect(facade!.deleteSessions(['failed'])).rejects.toThrow(
        'offline',
      );
    });
    expect(invalidateDeleted).not.toHaveBeenCalled();
  });

  it('marks and clears only successful archives in the owning workspace', async () => {
    const store = getSessionCatalogStore(
      mocks.workspace.client as DaemonClient,
    );
    let facade!: ReturnType<typeof useWebShellSessions>;
    function FacadeProbe() {
      facade = useWebShellSessions();
      return null;
    }
    legacy.mockResolvedValue({ sessions: [] });
    act(() => root.render(<FacadeProbe />));
    const { archiveSession, unarchiveSession } = mocks.workspace.actions;
    archiveSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    unarchiveSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => {
      await facade.archiveSession('same');
      expect(store.isSessionArchived('same', '/primary')).toBe(false);
      await facade.archiveSession('same');
      expect(store.isSessionArchived('same', '/primary')).toBe(true);
      expect(store.isSessionArchived('same')).toBe(false);
      store.markSessionsArchived(['same']);
      await facade.unarchiveSession('same');
      expect(store.isSessionArchived('same', '/primary')).toBe(true);
      await facade.unarchiveSession('same');
      expect(store.isSessionArchived('same', '/primary')).toBe(false);
      expect(store.isSessionArchived('same')).toBe(true);
    });
  });

  it('forwards a page that is stale mid-refresh without an error', async () => {
    legacy
      .mockResolvedValueOnce({ sessions: [{ sessionId: 'primary' }] })
      .mockReturnValueOnce(new Promise(() => {}));
    let facade: ReturnType<typeof useWebShellSessions> | undefined;

    function FacadeProbe() {
      facade = useWebShellSessions({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render(<FacadeProbe />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(facade!.stale).toBe(false);
    act(() => {
      void facade!.reload();
    });
    // Retained while the refresh is in flight: not a fresh answer, and not
    // an error either.
    expect(facade!.stale).toBe(true);
    expect(facade!.error).toBeUndefined();
  });

  it('keeps the legacy reload contract when a list request fails', async () => {
    legacy.mockRejectedValue(new Error('offline'));
    let facade: ReturnType<typeof useWebShellSessions> | undefined;

    function FacadeProbe() {
      facade = useWebShellSessions();
      return null;
    }

    act(() => root.render(<FacadeProbe />));
    let result: unknown;
    await act(async () => {
      result = await facade!.reload();
    });
    expect(result).toBeUndefined();
  });

  it('routes turn completions by live-state ownership', () => {
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);
    let controller: ReturnType<typeof useSessionCatalogController> | undefined;

    function ControllerProbe() {
      controller = useSessionCatalogController(client);
      return null;
    }

    act(() => root.render(<ControllerProbe />));
    const record = vi.spyOn(store, 'recordSessionActivity');
    const invalidate = vi.spyOn(store, 'invalidateWorkspace');
    const schedule = vi.spyOn(store, 'scheduleWorkspaceRefresh');

    // Without live-state ownership the legacy rescan path stays.
    act(() => controller!.turnCompleted('/w', 'sess-1'));
    expect(invalidate).toHaveBeenCalledWith('/w');
    expect(schedule).toHaveBeenCalledWith('/w');
    expect(store.snapshotSessionActivity('/w')).toBeUndefined();

    invalidate.mockClear();
    schedule.mockClear();
    const releaseLiveState = store.retainWorkspaceLiveState('/w');
    act(() => controller!.turnCompleted('/w', 'sess-1'));
    expect(record).toHaveBeenCalledWith('/w', 'sess-1');
    expect(store.snapshotSessionActivity('/w')?.get('sess-1')).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    releaseLiveState();
  });
});

describe('useSessionActivePromptState (#9487)', () => {
  function setQualifiedPage(sessions: unknown[]): ReturnType<typeof vi.fn> {
    const listPage = vi.fn().mockResolvedValue({ sessions });
    (mocks.workspace.client as { workspaceByCwd: unknown }).workspaceByCwd =
      vi.fn(() => ({ listWorkspaceSessionsPage: listPage }));
    return listPage;
  }

  function ActivePromptProbe({ sessionId = 'sess-1' }: { sessionId?: string }) {
    const { hasActivePrompt } = useSessionActivePromptState(
      mocks.workspace.client as DaemonClient,
      '/work',
      sessionId,
    );
    return <span>{String(hasActivePrompt)}</span>;
  }

  it('does not load the catalog while live-state is retained', async () => {
    const listPage = setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    const store = getSessionCatalogStore(
      mocks.workspace.client as DaemonClient,
    );
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(listPage).not.toHaveBeenCalled();
    expect(container.textContent).toBe('false');
    releaseLiveState();
  });

  it('loads the catalog fallback when live-state is not retained', async () => {
    const listPage = setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(listPage).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('true');
  });

  it('prefers the daemon live-state snapshot over a catalog page', async () => {
    setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // No live-state snapshot yet: the catalog page fallback answers.
    expect(container.textContent).toBe('true');

    act(() => {
      store.applyLiveState('/work', [
        {
          sessionId: 'sess-1',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    // Live state is authoritative even when it disagrees with the page.
    expect(container.textContent).toBe('false');

    act(() => {
      store.applyLiveState('/work', []);
    });
    // A session absent from the live response has no active prompt.
    expect(container.textContent).toBe('false');
  });

  it('is not authoritative until a live-state response covers the workspace', async () => {
    // `authoritative` gates settling a running turn: an answer that is only a
    // catalog page, or no answer at all, must never settle one.
    const listPage = vi.fn(
      () =>
        new Promise<{ sessions: unknown[] }>(() => {
          // never resolves: the fallback page is still in flight
        }),
    );
    (mocks.workspace.client as { workspaceByCwd: unknown }).workspaceByCwd =
      vi.fn(() => ({ listWorkspaceSessionsPage: listPage }));
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    function KnownProbe() {
      const state = useSessionActivePromptState(client, '/work', 'sess-1');
      return <span>{`${state.hasActivePrompt}/${state.authoritative}`}</span>;
    }

    await act(async () => {
      root.render(<KnownProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(container.textContent).toBe('false/false');

    act(() => {
      store.applyLiveState('/work', []);
    });
    // A live-state response that covers the workspace answers definitively:
    // absent from it means the session has no prompt in flight.
    expect(container.textContent).toBe('false/true');
  });

  it('tracks a live flip for a workspace it is already covering', async () => {
    // Regression: the subscription used to expose only "does this workspace
    // have live state", which stays true across polls — so useSyncExternalStore
    // bailed out of re-rendering on the one change that matters, and the reader
    // kept serving a stale answer through exactly the silent gaps this signal
    // exists to cover.
    setQualifiedPage([]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);
    const live = (hasActivePrompt: boolean) => [
      {
        sessionId: 'sess-1',
        clientCount: 1,
        hasActivePrompt,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ];

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // Establish live-state coverage first, so hasLiveSessions is already true.
    act(() => {
      store.applyLiveState('/work', live(false));
    });
    expect(container.textContent).toBe('false');
    // Now only the per-session flag flips.
    act(() => {
      store.applyLiveState('/work', live(true));
    });
    expect(container.textContent).toBe('true');
  });

  it('re-renders a subscribed page only when an agreeing live-state pass flips freshness', async () => {
    vi.useFakeTimers();
    try {
      const client = mocks.workspace.client as DaemonClient;
      const store = getSessionCatalogStore(client);
      const query: SessionCatalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: '/work',
        options: { pageSize: 25, archiveState: 'active' },
      };
      const row = {
        sessionId: 'row',
        workspaceCwd: '/work',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      };
      vi.setSystemTime(1_000_000);
      legacy.mockResolvedValue({ sessions: [row] });
      await store.loadOnce(query);

      let renders = 0;
      function RenderProbe() {
        renders += 1;
        const result = useSessionCatalogQuery(client, query, {});
        return <span>{result.liveStateAppliedAt ?? 'none'}</span>;
      }
      await act(async () => {
        root.render(<RenderProbe />);
      });
      const rendersAfterMount = renders;
      expect(container.textContent).toBe('none');

      // Agreeing pass: the stamp advances in place and the subscriber is not
      // woken, so the DOM does not churn on every poll.
      vi.setSystemTime(2_000_000);
      act(() => {
        store.applyLiveState('/work', [row]);
      });
      expect(renders).toBe(rendersAfterMount);
      expect(container.textContent).toBe('none');
      expect(store.getSnapshot(query).liveStateAppliedAt).toBe(2_000_000);

      // Crossing the visible window flips the page stale->fresh and wakes
      // the subscriber exactly once.
      store.noteStatusSurfaceVisible(2_000_500);
      vi.setSystemTime(2_001_000);
      act(() => {
        store.applyLiveState('/work', [row]);
      });
      expect(renders).toBe(rendersAfterMount + 1);
      expect(container.textContent).toBe('2001000');

      // Once fresh across the boundary, later agreeing passes stay silent.
      vi.setSystemTime(2_002_000);
      act(() => {
        store.applyLiveState('/work', [row]);
      });
      expect(renders).toBe(rendersAfterMount + 1);
      expect(container.textContent).toBe('2001000');
      expect(store.getSnapshot(query).liveStateAppliedAt).toBe(2_002_000);

      // A real row change still publishes a new snapshot and re-renders.
      vi.setSystemTime(2_003_000);
      await act(async () => {
        store.applyLiveState('/work', [
          { ...row, isWaitingForPermission: true },
        ]);
      });
      expect(renders).toBe(rendersAfterMount + 2);
      expect(container.textContent).toBe('2003000');
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes only authoritative live prompt state to the provider', async () => {
    setQualifiedPage([]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    function BridgeProbe({ sessionId = 'sess-1' }: { sessionId?: string }) {
      const active = useDaemonActivePromptBridge(client, '/work', sessionId);
      return <span>{String(active)}</span>;
    }

    await act(async () => {
      root.render(<BridgeProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      undefined,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      undefined,
    );

    act(() => {
      store.applyLiveState('/work', [
        {
          sessionId: 'sess-1',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    expect(container.textContent).toBe('true');
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      true,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      undefined,
    );

    act(() => {
      store.applyLiveState('/work', [], 123);
    });
    expect(container.textContent).toBe('false');
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      false,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      123,
    );
  });

  it('withholds a cached idle answer until a fresh poll covers the new session', async () => {
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);
    const live = [
      {
        sessionId: 'sess-1',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
      {
        sessionId: 'sess-2',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ];

    function BridgeProbe({ sessionId }: { sessionId: string }) {
      useDaemonActivePromptBridge(client, '/work', sessionId);
      return null;
    }

    act(() => root.render(<BridgeProbe sessionId="sess-1" />));
    act(() => store.applyLiveState('/work', live));
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      false,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      undefined,
    );

    const callsBeforeSwitch = mocks.setDaemonActivePrompt.mock.calls.length;
    act(() => root.render(<BridgeProbe sessionId="sess-2" />));
    expect(mocks.setDaemonActivePrompt).toHaveBeenCalledTimes(
      callsBeforeSwitch,
    );

    act(() => store.applyLiveState('/work', live));
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      false,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-2',
      },
      undefined,
      undefined,
    );
  });

  it('never lets the bounded fallback page settle a turn', async () => {
    // The catalog page is bounded and refetched on any invalidation, so a
    // running session can drop off it and come back. Lighting the indicator
    // from the page is fine; letting it settle a turn is the #9487 bug, so the
    // page answer is never authoritative — present or absent.
    setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    const client = mocks.workspace.client as DaemonClient;

    function AuthorityProbe() {
      const state = useSessionActivePromptState(client, '/work', 'sess-1');
      return <span>{`${state.hasActivePrompt}/${state.authoritative}`}</span>;
    }

    await act(async () => {
      root.render(<AuthorityProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // The row lights the indicator, but carries no settling power.
    expect(container.textContent).toBe('true/false');

    // The row falls off a refetched first page: still not authoritative, so
    // nothing downstream can read this as "the turn ended".
    setQualifiedPage([
      { sessionId: 'other', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    act(() => {
      getSessionCatalogStore(client).invalidateWorkspace('/work');
    });
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(container.textContent).toBe('false/false');
  });

  it('sees an active prompt the loaded catalog page does not contain', async () => {
    // The connected session fell off the bounded first page (20+ fresher
    // sessions): only the live-state snapshot can still see it.
    setQualifiedPage([
      { sessionId: 'other', workspaceCwd: '/work', hasActivePrompt: false },
    ]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(container.textContent).toBe('false');

    act(() => {
      store.applyLiveState('/work', [
        {
          sessionId: 'sess-1',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    expect(container.textContent).toBe('true');
  });

  it('keeps a turn-completion clear when every clearing refresh fails', async () => {
    vi.useFakeTimers();
    try {
      legacy
        .mockResolvedValueOnce({
          sessions: [
            { sessionId: 'sess-1', workspaceCwd: '/w', hasActivePrompt: true },
          ],
        })
        .mockRejectedValue(new Error('offline'));
      const client = mocks.workspace.client as DaemonClient;
      let controller: ReturnType<typeof useSessionCatalogController>;
      let latestFlag: boolean | undefined;

      function Probe() {
        controller = useSessionCatalogController(client);
        const result = useSessionCatalogQuery(
          client,
          { routeKind: 'legacy', workspaceCwd: '/w', options: {} },
          { autoLoad: true },
        );
        latestFlag = result.sessions[0]?.hasActivePrompt;
        return null;
      }

      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latestFlag!).toBe(true);

      act(() => controller!.turnCompleted('/w', 'sess-1'));
      // The optimistic clear lands ahead of any refresh.
      expect(latestFlag!).toBe(false);

      // Trailing refresh and error retries all fail (daemon restart window):
      // they must refresh the PAGE, never resurrect the stale true.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          SESSION_CATALOG_TRAILING_REFRESH_MS + 10,
        );
      });
      expect(latestFlag!).toBe(false);
      const callsAfterTrailing = legacy.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_CATALOG_ERROR_RETRY_MS + 10);
      });
      // The autoLoad subscription arms the store's error-retry timer, so the
      // catalog keeps reconciling instead of freezing on the failed refresh.
      expect(legacy.mock.calls.length).toBeGreaterThan(callsAfterTrailing);
      expect(latestFlag!).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies the polling predicate independently to each query', async () => {
    vi.useFakeTimers();
    try {
      legacy.mockResolvedValue({ sessions: [] });
      const client = mocks.workspace.client as DaemonClient;
      const queries: SessionCatalogQuery[] = [
        { routeKind: 'legacy', workspaceCwd: '/work', options: {} },
        {
          routeKind: 'legacy',
          workspaceCwd: '/work',
          options: { cursor: 'history' },
        },
      ];
      function Probe() {
        useSessionCatalogQueries(client, queries, {
          autoLoad: true,
          pollIntervalMs: 30_000,
          pollQueries: (_query, index) => index === 0,
        });
        return null;
      }
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(legacy).toHaveBeenCalledTimes(2);
      legacy.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(legacy).toHaveBeenCalledTimes(1);
      expect(legacy.mock.calls[0]?.[1]?.cursor).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-subscribes when pollQueries changes which queries should poll', async () => {
    vi.useFakeTimers();
    try {
      legacy.mockResolvedValue({ sessions: [] });
      const client = mocks.workspace.client as DaemonClient;
      const queries: SessionCatalogQuery[] = [
        { routeKind: 'legacy', workspaceCwd: '/a', options: {} },
        { routeKind: 'legacy', workspaceCwd: '/b', options: {} },
      ];
      function Probe({ pollB }: { pollB: boolean }) {
        useSessionCatalogQueries(client, queries, {
          autoLoad: true,
          pollIntervalMs: 3000,
          pollQueries: (query) => query.workspaceCwd === '/b' && pollB,
        });
        return null;
      }
      await act(async () => {
        root.render(<Probe pollB={false} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      legacy.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(legacy).not.toHaveBeenCalled();

      await act(async () => {
        root.render(<Probe pollB={true} />);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(legacy).toHaveBeenCalledTimes(1);
      expect(legacy.mock.calls[0]?.[0]).toBe('/b');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves untouched queries on their own poll schedule when one poll bit flips', async () => {
    vi.useFakeTimers();
    try {
      legacy.mockResolvedValue({ sessions: [] });
      const client = mocks.workspace.client as DaemonClient;
      const queries: SessionCatalogQuery[] = [
        { routeKind: 'legacy', workspaceCwd: '/a', options: {} },
        { routeKind: 'legacy', workspaceCwd: '/b', options: {} },
      ];
      function Probe({ pollB }: { pollB: boolean }) {
        useSessionCatalogQueries(client, queries, {
          autoLoad: true,
          pollIntervalMs: 3000,
          pollQueries: (query) => query.workspaceCwd !== '/b' || pollB,
        });
        return null;
      }
      await act(async () => {
        root.render(<Probe pollB={true} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      // Both workspaces are polling on a 3s schedule started at t=0.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      legacy.mockClear();

      // Flipping only /b's bit must not restart /a's schedule: /a still polls
      // at its original t=3000, not at flip-time + 3000.
      await act(async () => {
        root.render(<Probe pollB={false} />);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      expect(legacy.mock.calls.map((call) => call[0])).toEqual(['/a']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates useWorkspaceLiveStateCoverage reactively across retain and release', async () => {
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);
    function CoverageProbe() {
      const coverage = useWorkspaceLiveStateCoverage(client);
      return (
        <span>{`${coverage.isEnabled('/work')}/${coverage.getUserCount('/work')}`}</span>
      );
    }

    act(() => {
      root.render(<CoverageProbe />);
    });
    expect(container.textContent).toBe('false/0');

    let release!: () => void;
    act(() => {
      release = store.retainWorkspaceLiveState('/work');
    });
    expect(container.textContent).toBe('true/1');

    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('false/0');
  });
});
