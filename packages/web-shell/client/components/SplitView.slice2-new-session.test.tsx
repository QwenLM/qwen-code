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
import { I18nProvider } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let sessionsState: any[];
let otherSessionsState: any[];
let workspaceClient: {
  getStandaloneSession: ReturnType<typeof vi.fn>;
  createOrAttachSession: ReturnType<typeof vi.fn>;
  detachSession: ReturnType<typeof vi.fn>;
};
let reloadPrimaryMock: ReturnType<typeof vi.fn>;
let reloadOtherMock: ReturnType<typeof vi.fn>;

const PaneSessionContext = React.createContext<string | undefined>(undefined);

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: any) => {
    const lifecycle = React.useMemo(() => {
      const session = {
        sessionId: props.sessionId,
        clientId: props.clientId,
        detach: (opts?: { keepalive?: boolean }) =>
          workspaceClient.detachSession(props.sessionId, props.clientId, opts),
      };
      const adapterOwnedSessions = new WeakSet<object>();
      adapterOwnedSessions.add(session);
      return {
        sessionRef: { current: session },
        teardownRef: {
          current: createSessionPageHideState(
            'http://pagehide-fixture.invalid',
            'fixture-token',
          ),
        },
        eventStreamRef: { current: undefined },
        reconnectAbortRef: { current: undefined },
        pendingSessionLoadRef: { current: undefined },
        adapterOwnedSessions,
      };
    }, [props.clientId, props.sessionId]);
    React.useEffect(() => {
      const { sessionRef, teardownRef } = lifecycle;
      const session = sessionRef.current;
      if (!session) return;
      teardownRef.current.inFlightSessions.set(session, {
        baseUrl: teardownRef.current.baseUrl,
        token: teardownRef.current.token,
      });
      claimCreatedPanePageHideHandoff({
        sessionId: props.sessionId,
        clientId: props.clientId,
      });
      return registerSessionPageHideRelease(lifecycle);
    }, [lifecycle, props.clientId, props.sessionId]);
    return (
      <PaneSessionContext.Provider value={props.sessionId}>
        <div
          data-provider-session={props.sessionId}
          data-clientid={props.clientId}
          data-workspace={props.workspaceCwd}
        >
          {props.children}
        </div>
      </PaneSessionContext.Provider>
    );
  },
  useConnection: () => connectionState,
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: connectionState.capabilities,
    workspaceCwd: connectionState.workspaceCwd,
  }),
  useSession: () => {
    const sessionId = React.useContext(PaneSessionContext);
    return {
      connection: { status: 'connected', sessionId, error: undefined },
    };
  },
}));

vi.mock('../hooks/useScopedSessions', () => ({
  useScopedSessions: () => {
    const [settled, setSettled] = React.useState(false);
    const [sessions, setSessions] = React.useState<any[]>(() => sessionsState);
    React.useEffect(() => {
      setSettled(true);
      setSessions([...sessionsState]);
    }, []);
    const reload = React.useCallback(async () => {
      reloadPrimaryMock();
      setSessions([...sessionsState]);
      return sessionsState;
    }, []);
    return {
      sessions,
      reload,
      data: settled ? { sessions } : undefined,
      nextCursor: undefined,
      liveMergeFailed: false,
      truncated: false,
      error: undefined,
      stale: false,
    };
  },
}));

vi.mock('../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: otherSessionsState,
    loading: false,
    queriedCwds: Array.from(
      new Set(otherSessionsState.map((s) => s.workspaceCwd)),
    ),
    notReadyCwds: [],
    reload: React.useCallback(async () => {
      reloadOtherMock();
    }, []),
  }),
}));

vi.mock('./ChatPane', () => ({
  ChatPane: (props: any) => {
    const sessionId = React.useContext(PaneSessionContext);
    return (
      <section
        data-testid="chat-pane"
        data-pane-id={sessionId}
        data-pane-active={props.isActive ? '' : undefined}
        data-maximized={props.isMaximized ? 'true' : 'false'}
      >
        <span data-testid="pane-title">{props.title ?? sessionId}</span>
        {props.onToggleMaximize && (
          <button
            type="button"
            data-testid="pane-maximize"
            onClick={props.onToggleMaximize}
          >
            max
          </button>
        )}
        <button type="button" data-testid="pane-close" onClick={props.onClose}>
          close
        </button>
      </section>
    );
  },
}));
/* eslint-enable @typescript-eslint/no-explicit-any */

import { SplitView, type SplitViewProps } from './SplitView';
import {
  useSplitViewBridge,
  type SplitViewBridgeParams,
} from '../hooks/useSplitViewBridge';
import {
  claimCreatedPanePageHideHandoff,
  createSessionPageHideState,
  registerSessionPageHideRelease,
} from '../daemon/session/session-event-stream';

function ControlledSplitHarness({
  requestedPaneIds,
  actualPaneIdsRef,
  reconcileExternalSplitIntentRef,
  onSplitSessionIdsChange,
  onSessionCreated,
  onError,
  onExit,
}: {
  requestedPaneIds: readonly string[];
  actualPaneIdsRef?: { current: string[] };
  reconcileExternalSplitIntentRef?: SplitViewBridgeParams['reconcileExternalSplitIntentRef'];
  onSplitSessionIdsChange?: (sessionIds: string[]) => void;
  onSessionCreated?: SplitViewProps['onSessionCreated'];
  onError?: SplitViewProps['onError'];
  onExit?: SplitViewProps['onExit'];
}) {
  const initialPaneIdsRef = React.useRef([...requestedPaneIds]);
  const splitSessionIdsRef = actualPaneIdsRef ?? initialPaneIdsRef;
  const closeUsageTabsRef = React.useRef(vi.fn());
  const setSplitSessionIds = React.useRef(vi.fn()).current;
  const setOuterSplitPanePending = React.useRef(vi.fn()).current;
  const ownReconcileRef =
    React.useRef<
      SplitViewBridgeParams['reconcileExternalSplitIntentRef']['current']
    >(undefined);
  const onSplitSessionIdsChangeRef = React.useRef(onSplitSessionIdsChange);
  onSplitSessionIdsChangeRef.current = onSplitSessionIdsChange;
  const bridge = useSplitViewBridge({
    mainView: 'split',
    overloadPaused: false,
    sessionId: splitSessionIdsRef.current[0],
    closeUsageTabsRef,
    splitSessionIdsRef,
    externalSplitControlled: true,
    externalSplitRequestedIds: requestedPaneIds,
    setSplitSessionIds,
    setOuterSplitPanePending,
    reconcileExternalSplitIntentRef:
      reconcileExternalSplitIntentRef ?? ownReconcileRef,
    onSplitSessionIdsChangeRef,
  });
  return (
    <SplitView
      sessionIds={splitSessionIdsRef.current}
      onPanesChange={bridge.onPanesChange}
      onSessionCreated={onSessionCreated}
      onError={onError}
      onExit={onExit}
      {...bridge.paneProps}
    />
  );
}

function makeSession(
  id: string,
  displayName: string,
  workspaceCwd = '/repo/primary',
) {
  return {
    sessionId: id,
    displayName,
    workspaceCwd,
    updatedAt: '2026-12-10T10:00:00Z',
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SplitView slice 2 in-split new-session creation and trust boundaries', () => {
  let container: HTMLDivElement;
  let root: Root;
  const scrollIntoViewMock = vi.fn();

  beforeEach(() => {
    sessionStorage.clear();
    scrollIntoViewMock.mockReset();
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;
    reloadPrimaryMock = vi.fn();
    reloadOtherMock = vi.fn();

    workspaceClient = {
      getStandaloneSession: vi.fn().mockRejectedValue(new Error('not found')),
      createOrAttachSession: vi.fn(),
      detachSession: vi.fn().mockResolvedValue(undefined),
    };

    connectionState = {
      sessionId: 's1',
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: [],
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    sessionsState = [
      makeSession('s1', 'One'),
      makeSession('s2', 'Two'),
      makeSession('s3', 'Three'),
      makeSession('s4', 'Four'),
      makeSession('s5', 'Five'),
      makeSession('s6', 'Six'),
    ];
    otherSessionsState = [];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
    container.remove();
    sessionStorage.clear();
  });

  function renderSplit(props: Partial<SplitViewProps> = {}) {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitView onExit={vi.fn()} {...props} />
        </I18nProvider>,
      );
    });
  }

  function paneSlots(): HTMLDivElement[] {
    return Array.from(
      container.querySelectorAll<HTMLDivElement>('[data-pane-session-id]'),
    );
  }

  function paneOrder(): string[] {
    return paneSlots().map((el) => el.getAttribute('data-pane-session-id')!);
  }

  function targetDetachCalls(sessionId: string): unknown[][] {
    return workspaceClient.detachSession.mock.calls.filter(
      (call: unknown[]) => call[0] === sessionId,
    );
  }

  async function dispatchPageHide(persisted: boolean) {
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }));
      await Promise.resolve();
    });
  }

  it('creates a new session pane, focuses and scrolls it into view in controlled mode, reuses its create-time clientId, and exempts it from immediate catalog pruning', async () => {
    const onPanesChange = vi.fn();
    workspaceClient.createOrAttachSession.mockImplementation(
      async (_req: unknown, clientId: string) => ({
        sessionId: 's-new-1',
        clientId,
        workspaceCwd: '/repo/primary',
      }),
    );

    function ControlledHarness() {
      const [ids, setIds] = React.useState(['s1', 's2']);
      return (
        <I18nProvider language="en">
          <SplitView
            sessionIds={ids}
            onPanesChange={(next) => {
              onPanesChange(next);
              setIds(next);
            }}
            onExit={vi.fn()}
          />
        </I18nProvider>
      );
    }

    act(() => root.render(<ControlledHarness />));
    act(() => {
      paneSlots()[0]!
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    expect(paneSlots()[1]!.hasAttribute('data-pane-hidden')).toBe(true);
    scrollIntoViewMock.mockClear();

    const newBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    await act(async () => {
      newBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledOnce();
    const [req, createClientId] =
      workspaceClient.createOrAttachSession.mock.calls[0]!;
    expect(req).toEqual({
      sessionScope: 'thread',
      workspaceCwd: '/repo/primary',
    });
    expect(createClientId).toMatch(/^split-pane:.*:new:1$/);
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1', 's2', 's-new-1']);
    expect(paneOrder()).toEqual(['s1', 's2', 's-new-1']);
    expect(paneSlots()[2]!.hasAttribute('data-pane-hidden')).toBe(false);
    expect(scrollIntoViewMock).toHaveBeenCalled();
    expect(document.activeElement).toBe(paneSlots()[2]);

    const providerEl = container.querySelector(
      '[data-provider-session="s-new-1"]',
    )!;
    expect(providerEl.getAttribute('data-clientid')).toBe(createClientId);
    expect(reloadPrimaryMock).toHaveBeenCalled();
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();

    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-new-1',
      clientId: 'duplicate-session-client',
      workspaceCwd: '/repo/primary',
    });
    await act(async () => {
      newBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledWith(
      's-new-1',
      'duplicate-session-client',
    );
    expect(providerEl.getAttribute('data-clientid')).toBe(createClientId);
    expect(onPanesChange).toHaveBeenCalledOnce();
  });

  it('waits for the host session-created lifecycle before admitting the pane', async () => {
    let ready!: () => void;
    const hostReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const onSessionCreated = vi.fn(() => hostReady);
    const onPanesChange = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValue({
      sessionId: 's-prepared',
      clientId: 'prepared-client',
      workspaceCwd: '/repo/primary',
    });
    function HostAcceptedHarness() {
      const [ids, setIds] = React.useState(['s1', 's2']);
      return (
        <I18nProvider language="en">
          <SplitView
            sessionIds={ids}
            onPanesChange={(next) => {
              onPanesChange(next);
              setIds(next);
            }}
            onSessionCreated={onSessionCreated}
            onExit={vi.fn()}
          />
        </I18nProvider>
      );
    }
    act(() => root.render(<HostAcceptedHarness />));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith('s-prepared');
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();

    await act(async () => {
      ready();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenCalledExactlyOnceWith([
      's1',
      's2',
      's-prepared',
    ]);
    expect(
      container
        .querySelector('[data-provider-session="s-prepared"]')
        ?.getAttribute('data-clientid'),
    ).toBe('prepared-client');
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();
  });

  it('detaches immediately without an error when a deferred host callback becomes read-only', async () => {
    vi.useFakeTimers();
    const host = createDeferred<void>();
    const onSessionCreated = vi.fn(() => host.promise);
    const onPanesChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-deferred-readonly',
      clientId: 'deferred-readonly-client',
      workspaceCwd: '/repo/primary',
    });
    const props = {
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onSessionCreated,
      onError,
      canAcceptNewPanes: true,
    };
    renderSplit(props);
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    await act(async () => {
      trigger.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith(
      's-deferred-readonly',
    );
    act(() => {
      trigger.disabled = false;
      trigger.click();
    });
    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledOnce();

    renderSplit({ ...props, canAcceptNewPanes: false });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-deferred-readonly',
      'deferred-readonly-client',
    );
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
    expect(
      container.querySelector('[data-provider-session="s-deferred-readonly"]'),
    ).toBeNull();

    await act(async () => {
      host.resolve();
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledOnce();
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('detaches immediately on unmount and ignores a late deferred host rejection', async () => {
    vi.useFakeTimers();
    const host = createDeferred<void>();
    const onPanesChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-deferred-unmount',
      clientId: 'deferred-unmount-client',
      workspaceCwd: '/repo/primary',
    });
    const lateFailure = new Error('late host failure');
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onSessionCreated: () => host.promise,
      onError,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => root.unmount());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-deferred-unmount',
      'deferred-unmount-client',
    );
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-provider-session="s-deferred-unmount"]'),
    ).toBeNull();

    await act(async () => {
      host.reject(lateFailure);
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledOnce();
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    root = createRoot(container);
  });

  it('cancels a deferred create when the picker synchronously fills capacity without host apply', async () => {
    vi.useFakeTimers();
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const host = createDeferred<void>();
    const onSplitSessionIdsChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-deferred-capacity',
      clientId: 'deferred-capacity-client',
      workspaceCwd: '/repo/primary',
    });
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onSessionCreated={() => host.promise}
          onError={onError}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
        .click();
    });
    act(() =>
      container
        .querySelector<HTMLElement>('[role="option"][aria-label="Six"]')!
        .click(),
    );
    expect(onSplitSessionIdsChange).toHaveBeenCalledExactlyOnceWith([
      ...paneIds,
      's6',
    ]);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-deferred-capacity',
      'deferred-capacity-client',
    );
    expect(onError).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(paneIds);
    expect(
      container.querySelector('[data-provider-session="s-deferred-capacity"]'),
    ).toBeNull();

    await act(async () => {
      host.resolve();
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledOnce();
    expect(onSplitSessionIdsChange).toHaveBeenCalledExactlyOnceWith([
      ...paneIds,
      's6',
    ]);
    expect(onError).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )?.disabled,
    ).toBe(true);
  });

  it('defers host-props capacity cancellation until after commit in StrictMode', async () => {
    vi.useFakeTimers();
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const host = createDeferred<void>();
    const onSplitSessionIdsChange = vi.fn();
    const onError = vi.fn();
    const events: string[] = [];
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-deferred-props-capacity',
      clientId: 'deferred-props-capacity-client',
      workspaceCwd: '/repo/primary',
    });
    workspaceClient.detachSession.mockImplementation(async () => {
      events.push('detach');
    });

    function CommitBoundary({ children }: { children: React.ReactNode }) {
      React.useLayoutEffect(() => {
        events.push('commit');
      });
      return children;
    }
    const renderHost = (requestedPaneIds: readonly string[]) => {
      act(() =>
        root.render(
          <React.StrictMode>
            <CommitBoundary>
              <ControlledSplitHarness
                requestedPaneIds={requestedPaneIds}
                onSplitSessionIdsChange={onSplitSessionIdsChange}
                onSessionCreated={() => host.promise}
                onError={onError}
              />
            </CommitBoundary>
          </React.StrictMode>,
        ),
      );
    };

    renderHost(paneIds);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    events.length = 0;

    renderHost([...paneIds, 's6']);
    expect(events.indexOf('commit')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('detach')).toBeGreaterThan(events.indexOf('commit'));
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-deferred-props-capacity',
      'deferred-props-capacity-client',
    );
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      host.resolve();
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(onSplitSessionIdsChange).not.toHaveBeenCalled();
  });

  it('admits a legitimate deferred sixth pane with its original clientId', async () => {
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const actualPaneIdsRef = { current: [...paneIds] };
    const host = createDeferred<void>();
    const onSplitSessionIdsChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's6',
      clientId: 'deferred-sixth-client',
      workspaceCwd: '/repo/primary',
    });
    const onSessionCreated = () => host.promise;
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          actualPaneIdsRef={actualPaneIdsRef}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onSessionCreated={onSessionCreated}
          onError={onError}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      host.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSplitSessionIdsChange).toHaveBeenCalledExactlyOnceWith([
      ...paneIds,
      's6',
    ]);

    actualPaneIdsRef.current = [...paneIds, 's6'];
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={actualPaneIdsRef.current}
          actualPaneIdsRef={actualPaneIdsRef}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onSessionCreated={onSessionCreated}
          onError={onError}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-provider-session="s6"]')
        ?.getAttribute('data-clientid'),
    ).toBe('deferred-sixth-client');
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('detaches a new pane attachment when the host session-created lifecycle fails', async () => {
    const failure = new Error('host registration failed');
    const onSessionCreated = vi.fn(() => Promise.reject(failure));
    const onPanesChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValue({
      sessionId: 's-rejected',
      clientId: 'rejected-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onSessionCreated,
      onError,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith('s-rejected');
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-rejected',
      'rejected-client',
    );
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      failure,
      'Failed to create session',
    );
  });

  it('fails closed for an embedded session adapter without issuing raw daemon creates', async () => {
    const adapter = {
      supportsWorkspace: true,
      createClient: vi.fn(),
      create: vi.fn(),
      load: vi.fn(),
      submitPrompt: vi.fn(),
    };
    renderSplit({ sessionIds: ['s1', 's2'], sessionAdapter: adapter });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(trigger.disabled).toBe(true);
    expect(trigger.title).toBe(
      'New panes are not supported for this session host.',
    );
    await act(async () => {
      trigger.disabled = false;
      trigger.click();
      await Promise.resolve();
    });
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
  });

  it('fails closed when a controlled pane list has no change handler', () => {
    renderSplit({ sessionIds: ['s1', 's2'] });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(trigger.disabled).toBe(true);
    expect(trigger.title).toBe(
      'This controlled pane list cannot accept new panes.',
    );
    act(() => {
      trigger.disabled = false;
      trigger.click();
    });
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
  });

  it('rechecks host admission when an in-flight creation becomes read-only', async () => {
    let resolveCreate!: (value: unknown) => void;
    workspaceClient.createOrAttachSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const onPanesChange = vi.fn();
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange,
      canAcceptNewPanes: true,
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledOnce();
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange,
      canAcceptNewPanes: false,
    });

    await act(async () => {
      resolveCreate({
        sessionId: 's-readonly-late',
        clientId: 'readonly-late-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-readonly-late',
      'readonly-late-client',
    );
    expect(paneOrder()).toEqual(['s1', 's2']);
  });

  it('does not use a controlled callback removed while creation is in flight', async () => {
    let resolveCreate!: (value: unknown) => void;
    workspaceClient.createOrAttachSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const removedCallback = vi.fn();
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: removedCallback,
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    renderSplit({ sessionIds: ['s1', 's2'] });

    await act(async () => {
      resolveCreate({
        sessionId: 's-callback-removed',
        clientId: 'callback-removed-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(removedCallback).not.toHaveBeenCalled();
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-callback-removed',
      'callback-removed-client',
    );
    expect(paneOrder()).toEqual(['s1', 's2']);
  });

  it('refuses creation when pending intent already fills pane capacity', () => {
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      pendingPaneCount: 6,
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(trigger.disabled).toBe(true);
    expect(trigger.title).toBe(
      'This controlled pane list cannot accept new panes.',
    );
    act(() => {
      trigger.disabled = false;
      trigger.click();
    });
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
  });

  it('offers only trusted non-live workspaces in multi-workspace new-session menu, defers Escape while maximized, and spawns in chosen cwd', async () => {
    connectionState = {
      sessionId: 's1',
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: [],
        workspaces: [
          { id: 'w1', cwd: '/repo/primary', primary: true, trusted: true },
          { id: 'w2', cwd: '/repo/backend', primary: false, trusted: true },
          { id: 'w3', cwd: '/repo/untrusted', primary: false, trusted: false },
          {
            id: 'w4',
            cwd: '/repo/live',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      },
    };
    workspaceClient.createOrAttachSession.mockResolvedValue({
      sessionId: 's-backend',
      clientId: 'srv-client',
      workspaceCwd: '/repo/backend',
    });

    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });

    act(() => {
      paneSlots()[0]!
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    expect(paneSlots()[1]!.hasAttribute('data-pane-hidden')).toBe(true);

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Enter',
        }),
      );
    });
    const openMenu = document.querySelector<HTMLElement>(
      '[data-testid="split-new-session-menu"]',
    )!;
    expect(openMenu).not.toBeNull();
    act(() => {
      openMenu.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="split-new-session-menu"]'),
    ).toBeNull();
    expect(paneSlots()[1]!.hasAttribute('data-pane-hidden')).toBe(true);

    act(() => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Enter',
        }),
      );
    });
    const menuItems = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="split-new-session-menu"] [role="menuitem"]',
      ),
    );
    expect(menuItems.map((b) => b.title)).toEqual([
      '/repo/primary',
      '/repo/backend',
    ]);

    await act(async () => {
      menuItems[1]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledWith(
      { sessionScope: 'thread', workspaceCwd: '/repo/backend' },
      expect.any(String),
    );
    expect(onPanesChange).toHaveBeenCalledWith(['s1', 's2', 's-backend']);
    renderSplit({ sessionIds: ['s1', 's2', 's-backend'], onPanesChange });
    await act(async () => {
      await Promise.resolve();
    });
    expect(reloadOtherMock).toHaveBeenCalled();
  });

  it('detaches newly created session on unmount, capacity race, or duplicate id, and reports errors without breaking panes', async () => {
    let resolveCreate!: (value: unknown) => void;
    workspaceClient.createOrAttachSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );

    renderSplit();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });

    act(() => root.unmount());
    await act(async () => {
      resolveCreate({
        sessionId: 's-orphan',
        clientId: 'orphan-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledWith(
      's-orphan',
      'orphan-client',
    );

    root = createRoot(container);
    workspaceClient.detachSession.mockClear();
    let resolveCapacity!: (value: unknown) => void;
    workspaceClient.createOrAttachSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCapacity = resolve;
      }),
    );
    const onPanesChangeCapacity = vi.fn();
    renderSplit({
      sessionIds: ['s1', 's2', 's3', 's4', 's5'],
      onPanesChange: onPanesChangeCapacity,
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    renderSplit({
      sessionIds: ['s1', 's2', 's3', 's4', 's5', 's6'],
      onPanesChange: onPanesChangeCapacity,
    });
    await act(async () => {
      resolveCapacity({
        sessionId: 's-over-cap',
        clientId: 'over-cap-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledWith(
      's-over-cap',
      'over-cap-client',
    );
    expect(onPanesChangeCapacity).not.toHaveBeenCalled();

    workspaceClient.detachSession.mockClear();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's2',
      clientId: 'dup-client',
      workspaceCwd: '/repo/primary',
    });
    const onPanesChangeDup = vi.fn();
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: onPanesChangeDup,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledWith(
      's2',
      'dup-client',
    );
    expect(onPanesChangeDup).not.toHaveBeenCalled();

    const createErr = new Error('daemon overloaded');
    workspaceClient.createOrAttachSession.mockRejectedValueOnce(createErr);
    const onError = vi.fn();
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      onError,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledWith(createErr, 'Failed to create session');
    expect(paneOrder()).toEqual(['s1', 's2']);

    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      overloadPaused: true,
    });
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )!.disabled,
    ).toBe(true);

    connectionState = {
      sessionId: 's1',
      workspaceCwd: '/repo/untrusted',
      capabilities: {
        features: [],
        workspaces: [
          {
            id: 'w-u',
            cwd: '/repo/untrusted',
            primary: true,
            trusted: false,
          },
        ],
      },
    };
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      overloadPaused: false,
    });
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )!.disabled,
    ).toBe(true);
  });

  it('allows a locked trusted workspace from the merged list before the capability snapshot includes it', async () => {
    connectionState.capabilities.workspaces = [
      {
        id: 'stale-snapshot',
        cwd: '/repo/stale',
        primary: true,
        trusted: true,
      },
    ];
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      workspaceCwd: '/repo/locked',
      workspaces: [
        {
          id: 'locked',
          cwd: '/repo/locked',
          primary: true,
          trusted: true,
        },
      ],
    });
    const createBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(createBtn.disabled).toBe(false);
    workspaceClient.createOrAttachSession.mockResolvedValue({
      sessionId: 's-locked',
      workspaceCwd: '/repo/locked',
    });
    await act(async () => {
      createBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      workspaceClient.createOrAttachSession,
    ).toHaveBeenCalledExactlyOnceWith(
      { sessionScope: 'thread', workspaceCwd: '/repo/locked' },
      expect.stringMatching(/^split-pane:/),
    );
  });

  it('restores the workspace trigger when a selected workspace creation is rejected', async () => {
    connectionState.capabilities.workspaces.push({
      id: 'secondary',
      cwd: '/repo/secondary',
      primary: false,
      trusted: true,
    });
    const error = new Error('workspace unavailable');
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockRejectedValue(error);
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      onError,
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Enter',
        }),
      );
    });
    const item = document.querySelector<HTMLElement>(
      '[data-testid="split-new-session-menu"] [role="menuitem"]',
    )!;
    await act(async () => {
      item.click();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledWith(
      { sessionScope: 'thread', workspaceCwd: '/repo/primary' },
      expect.stringMatching(/^split-pane:/),
    );
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      error,
      'Failed to create session',
    );
    expect(document.activeElement).toBe(trigger);
    expect(paneOrder()).toEqual(['s1', 's2']);
  });

  it('fails closed when the locked workspace is absent from both workspace lists', () => {
    connectionState = {
      sessionId: 's1',
      workspaceCwd: '/repo/locked',
      capabilities: {
        features: [],
        workspaces: [
          {
            id: 'other',
            cwd: '/repo/elsewhere',
            primary: true,
            trusted: true,
          },
        ],
      },
    };
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      workspaceCwd: '/repo/locked',
    });
    const createBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(createBtn.disabled).toBe(true);
    act(() => createBtn.click());
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
  });

  it('preserves the legacy creation fallback only when catalog metadata is absent', async () => {
    connectionState.capabilities = { features: [] };
    workspaceClient.createOrAttachSession.mockResolvedValue({
      sessionId: 'legacy-pane',
      clientId: 'legacy-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      workspaceCwd: '/repo/primary',
    });
    const createBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(createBtn.disabled).toBe(false);
    await act(async () => {
      createBtn.click();
      await Promise.resolve();
    });
    expect(
      workspaceClient.createOrAttachSession,
    ).toHaveBeenCalledExactlyOnceWith(
      { sessionScope: 'thread', workspaceCwd: '/repo/primary' },
      expect.stringMatching(/^split-pane:/),
    );
  });

  it('fails closed for an explicitly empty advertised workspace catalog', () => {
    connectionState = {
      sessionId: 's1',
      workspaceCwd: '/repo/unadvertised',
      capabilities: { features: [], workspaces: [] },
    };
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      workspaceCwd: '/repo/unadvertised',
    });
    const createBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(createBtn.disabled).toBe(true);
    act(() => createBtn.click());
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
  });

  it('does not treat an explicitly empty merged list as the legacy fallback', () => {
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      workspaceCwd: '/repo/locked',
      workspaces: [],
    });
    const createBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(createBtn.disabled).toBe(true);
    act(() => createBtn.click());
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
  });

  it('does not abandon a host-accepted creation while classification is pending', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const onPanesChange = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-pending-classification',
      clientId: 'created-before-classification',
      workspaceCwd: '/repo/primary',
    });
    const props = {
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onError,
    };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenLastCalledWith([
      's1',
      's2',
      's-pending-classification',
    ]);
    vi.advanceTimersByTime(10_000);
    renderSplit({
      ...props,
      externallyAcceptedPaneIds: ['s1', 's2', 's-pending-classification'],
    });

    await act(async () => {
      vi.advanceTimersByTime(20_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    renderSplit({
      ...props,
      sessionIds: ['s1', 's2', 's-pending-classification'],
      externallyAcceptedPaneIds: ['s1', 's2', 's-pending-classification'],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-provider-session="s-pending-classification"]')
        ?.getAttribute('data-clientid'),
    ).toBe('created-before-classification');
    expect(onError).not.toHaveBeenCalled();
  });

  it('rejects a seventh native create when an unsettled picker intent already fills capacity', async () => {
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const onSplitSessionIdsChange = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 'seventh-created',
      clientId: 'seventh-created-client',
      workspaceCwd: '/repo/primary',
    });
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
        />,
      ),
    );
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
        .click();
    });
    const choice = container.querySelector<HTMLElement>(
      '[role="option"][aria-label="Six"]',
    );
    expect(choice).not.toBeNull();
    act(() => choice!.click());
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      ...paneIds,
      's6',
    ]);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(paneIds);
  });

  it('does not abandon an older picker intent when native creation returns the same id', async () => {
    vi.useFakeTimers();
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const onSplitSessionIdsChange = vi.fn();
    const onError = vi.fn();
    let resolveCreate!: (created: {
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }) => void;
    workspaceClient.createOrAttachSession.mockReturnValue(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onError={onError}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!
        .click();
    });
    act(() =>
      container
        .querySelector<HTMLElement>('[role="option"][aria-label="Six"]')!
        .click(),
    );
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      ...paneIds,
      's6',
    ]);

    await act(async () => {
      resolveCreate({
        sessionId: 's6',
        clientId: 'duplicate-native-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's6',
      'duplicate-native-client',
    );
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
    });
    expect(onSplitSessionIdsChange).toHaveBeenCalledExactlyOnceWith([
      ...paneIds,
      's6',
    ]);
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's6',
      'duplicate-native-client',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps a sixth in-flight creation writable through parent capacity renders', async () => {
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const onSplitSessionIdsChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-sixth',
      clientId: 'sixth-client',
      workspaceCwd: '/repo/primary',
    });
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onError={onError}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      ...paneIds,
      's-sixth',
    ]);

    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onError={onError}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();
  });

  it('refreshes capacity when a rejected sixth creation times out without host rerenders', async () => {
    vi.useFakeTimers();
    const paneIds = ['s1', 's2', 's3', 's4', 's5'];
    const onSplitSessionIdsChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-timeout-sixth',
      clientId: 'timeout-sixth-client',
      workspaceCwd: '/repo/primary',
    });
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onError={onError}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={paneIds}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onError={onError}
        />,
      ),
    );

    await act(async () => {
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-timeout-sixth',
      'timeout-sixth-client',
    );
    expect(onError).toHaveBeenCalledOnce();
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )?.disabled,
    ).toBe(false);
  });

  it('exits an empty split after the last abandoned creation times out without host rerenders', async () => {
    vi.useFakeTimers();
    const actualPaneIdsRef = { current: ['s1'] };
    const reconcileExternalSplitIntentRef: SplitViewBridgeParams['reconcileExternalSplitIntentRef'] =
      { current: undefined };
    const onSplitSessionIdsChange = vi.fn();
    const onError = vi.fn();
    const onExit = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-empty',
      clientId: 'empty-client',
      workspaceCwd: '/repo/primary',
    });
    act(() =>
      root.render(
        <ControlledSplitHarness
          requestedPaneIds={['s1']}
          actualPaneIdsRef={actualPaneIdsRef}
          reconcileExternalSplitIntentRef={reconcileExternalSplitIntentRef}
          onSplitSessionIdsChange={onSplitSessionIdsChange}
          onError={onError}
          onExit={onExit}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      actualPaneIdsRef.current = [];
      reconcileExternalSplitIntentRef.current?.(['s1'], []);
    });
    expect(onExit).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-empty',
      'empty-client',
    );
    expect(onError).toHaveBeenCalledOnce();
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('detaches a host-accepted creation withdrawn before its actual pane appears', async () => {
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-withdrawn',
      clientId: 'withdrawn-client',
      workspaceCwd: '/repo/primary',
    });
    const props = {
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      onError,
    };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    renderSplit({
      ...props,
      externallyAcceptedPaneIds: ['s1', 's2', 's-withdrawn'],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).not.toHaveBeenCalled();

    renderSplit({ ...props, externallyAcceptedPaneIds: ['s1', 's2'] });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-withdrawn',
      'withdrawn-client',
    );
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      new Error('The host did not accept the new pane.'),
      'Failed to create session',
    );
  });

  it('keeps an empty classified split mounted while another pane intent is pending', () => {
    const onExit = vi.fn();
    renderSplit({ sessionIds: ['s1'], pendingPaneCount: 1, onExit });
    renderSplit({ sessionIds: [], pendingPaneCount: 1, onExit });
    expect(onExit).not.toHaveBeenCalled();

    renderSplit({ sessionIds: [], pendingPaneCount: 0, onExit });
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('preserves creation error handling when the host rollback also throws', async () => {
    const proposalError = new Error('host proposal failed');
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-host-error',
      clientId: 'host-error-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({
      sessionIds: ['s1'],
      onPanesChange: () => {
        throw proposalError;
      },
      onPaneCreationAbandoned: () => {
        throw new Error('host rollback failed');
      },
      onError,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledWith(
      proposalError,
      'Failed to create session',
    );
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-host-error',
      'host-error-client',
    );
    expect(
      container.querySelector('[data-pane-session-id="s1"]'),
    ).not.toBeNull();
  });

  it('detaches a controlled creation that is never accepted and on unmount', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-timeout',
      clientId: 'timeout-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
      onError,
    });
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="split-new-session"]',
      )!;
    await act(async () => {
      trigger().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(trigger().disabled).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(29_999);
      expect(workspaceClient.detachSession).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledExactlyOnceWith(
      's-timeout',
      'timeout-client',
    );
    expect(onError).toHaveBeenCalledOnce();
    expect(trigger().disabled).toBe(false);
    expect(paneOrder()).toEqual(['s1', 's2']);

    act(() => root.unmount());
    root = createRoot(container);
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-abandoned',
      clientId: 'abandoned-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange: vi.fn(),
    });
    await act(async () => {
      trigger().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    expect(workspaceClient.detachSession).toHaveBeenCalledTimes(2);
    expect(workspaceClient.detachSession).toHaveBeenLastCalledWith(
      's-abandoned',
      'abandoned-client',
    );
  });

  it('does not let a late creation steal focus or cancel a later maximize', async () => {
    let resolveCreate!: (value: unknown) => void;
    workspaceClient.createOrAttachSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });

    act(() => {
      paneSlots()[0]!.focus();
      paneSlots()[0]!
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    expect(paneSlots()[1]!.hasAttribute('data-pane-hidden')).toBe(true);
    const focused = document.activeElement;

    await act(async () => {
      resolveCreate({
        sessionId: 's-focus',
        clientId: 'focus-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    renderSplit({
      sessionIds: ['s1', 's2', 's-focus'],
      onPanesChange,
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(paneSlots()[0]!.hasAttribute('data-pane-hidden')).toBe(false);
    expect(paneSlots()[1]!.hasAttribute('data-pane-hidden')).toBe(true);
    expect(paneSlots()[2]!.hasAttribute('data-pane-hidden')).toBe(true);
    expect(document.activeElement).toBe(focused);
    expect(document.activeElement).not.toBe(paneSlots()[2]);
  });

  it.each(['focus', 'pointer'])(
    'preserves toolbar %s intent during a deferred create',
    async (mode) => {
      let resolveCreate!: (value: unknown) => void;
      workspaceClient.createOrAttachSession.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
      );
      const onPanesChange = vi.fn();
      renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="split-new-session"]',
          )!
          .click();
      });
      const copyButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="split-copy-link"]',
      )!;
      act(() => {
        if (mode === 'focus') copyButton.focus();
        else {
          copyButton.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        }
      });
      const intentElement = document.activeElement;
      const sessionId = `s-toolbar-${mode}`;
      await act(async () => {
        resolveCreate({
          sessionId,
          clientId: `${sessionId}-client`,
          workspaceCwd: '/repo/primary',
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      renderSplit({
        sessionIds: ['s1', 's2', sessionId],
        onPanesChange,
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(intentElement);
      expect(document.activeElement).not.toBe(paneSlots()[2]);
      expect(
        paneSlots()[0]!
          .querySelector('[data-testid="chat-pane"]')
          ?.hasAttribute('data-pane-active'),
      ).toBe(true);
    },
  );

  it('prefers the locally created pane focus in a same-batch picker append', async () => {
    let resolveCreate!: (value: unknown) => void;
    workspaceClient.createOrAttachSession.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
    });
    await act(async () => {
      resolveCreate({
        sessionId: 's-native',
        clientId: 'native-client',
        workspaceCwd: '/repo/primary',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    renderSplit({
      sessionIds: ['s1', 's2', 's-picker', 's-native'],
      onPanesChange,
    });
    await act(async () => {
      await Promise.resolve();
    });

    const native = paneSlots().find(
      (pane) => pane.getAttribute('data-pane-session-id') === 's-native',
    )!;
    const picker = paneSlots().find(
      (pane) => pane.getAttribute('data-pane-session-id') === 's-picker',
    )!;
    expect(document.activeElement).toBe(native);
    expect(document.activeElement).not.toBe(picker);
    expect(
      container
        .querySelector('[data-provider-session="s-native"]')
        ?.getAttribute('data-clientid'),
    ).toBe('native-client');
  });

  it('preserves create-time clientId across an intermediate controlled-mode rerender before parent appends the new id', async () => {
    workspaceClient.createOrAttachSession.mockImplementation(
      async (_req: unknown, clientId: string) => ({
        sessionId: 's-delayed',
        clientId,
        workspaceCwd: '/repo/primary',
      }),
    );

    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const createClientId =
      workspaceClient.createOrAttachSession.mock.calls[0]![1];
    expect(onPanesChange).toHaveBeenCalledWith(['s1', 's2', 's-delayed']);

    renderSplit({ sessionIds: ['s1'], onPanesChange });
    renderSplit({ sessionIds: ['s1', 's-delayed'], onPanesChange });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const provider = container.querySelector(
      '[data-provider-session="s-delayed"]',
    )!;
    expect(provider.getAttribute('data-clientid')).toBe(createClientId);
  });

  it('passes the creation workspace to the provider when the merged catalog is newer than the connection snapshot', async () => {
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-secondary',
      clientId: 'secondary-client',
      workspaceCwd: '/repo/secondary',
    });
    const onPanesChange = vi.fn();
    function Harness() {
      const [ids, setIds] = React.useState(['s1']);
      return (
        <I18nProvider language="en">
          <SplitView
            sessionIds={ids}
            onPanesChange={(next) => {
              onPanesChange(next);
              setIds(next);
            }}
            onExit={vi.fn()}
            workspaces={[
              {
                id: 'primary',
                cwd: '/repo/primary',
                primary: true,
                trusted: true,
              },
              {
                id: 'secondary',
                cwd: '/repo/secondary',
                primary: false,
                trusted: true,
              },
            ]}
          />
        </I18nProvider>
      );
    }
    act(() => root.render(<Harness />));
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Enter',
          }),
        );
    });
    const menuItems = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="split-new-session-menu"] [role="menuitem"]',
      ),
    );
    expect(menuItems.map((item) => item.title)).toEqual([
      '/repo/primary',
      '/repo/secondary',
    ]);
    await act(async () => {
      menuItems[1]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.createOrAttachSession).toHaveBeenCalledWith(
      { sessionScope: 'thread', workspaceCwd: '/repo/secondary' },
      expect.any(String),
    );
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-provider-session="s-secondary"]')
          ?.getAttribute('data-workspace'),
      ).toBe('/repo/secondary');
    });
    expect(
      container
        .querySelector('[data-provider-session="s-secondary"]')
        ?.getAttribute('data-clientid'),
    ).toBe('secondary-client');
  });

  it('silently cancels a pending controlled adoption when the writer is removed', async () => {
    const onPanesChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-adoption-readonly',
      clientId: 'adoption-readonly-client',
      workspaceCwd: '/repo/primary',
    });
    const props = {
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onError,
      canAcceptNewPanes: true,
    };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenLastCalledWith([
      's1',
      's2',
      's-adoption-readonly',
    ]);

    renderSplit({ ...props, canAcceptNewPanes: false });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(targetDetachCalls('s-adoption-readonly')).toEqual([
      ['s-adoption-readonly', 'adoption-readonly-client'],
    ]);
    expect(onError).not.toHaveBeenCalled();
    expect(onPanesChange).toHaveBeenCalledOnce();
  });

  it('keeps a direct split open while its native create is awaiting a result', async () => {
    const creation = createDeferred<{
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    }>();
    workspaceClient.createOrAttachSession.mockReturnValue(creation.promise);
    const onExit = vi.fn();
    const props = { sessionIds: ['s1'], onPanesChange: vi.fn(), onExit };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
    });
    renderSplit({ ...props, sessionIds: [] });
    await act(async () => Promise.resolve());
    expect(onExit).not.toHaveBeenCalled();
    await act(async () => {
      creation.resolve({
        sessionId: 's-direct-creating',
        clientId: 'direct-creating-client',
        workspaceCwd: '/repo/primary',
      });
    });
  });

  it('keeps a direct split open while its controlled adoption is pending', async () => {
    const onExit = vi.fn();
    const onPanesChange = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-direct-empty',
      clientId: 'direct-empty-client',
      workspaceCwd: '/repo/primary',
    });
    const props = { sessionIds: ['s1'], onPanesChange, onExit };
    renderSplit(props);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1', 's-direct-empty']);

    renderSplit({ ...props, sessionIds: [] });
    await act(async () => Promise.resolve());
    expect(onExit).not.toHaveBeenCalled();

    renderSplit({ ...props, sessionIds: ['s1', 's-direct-empty'] });
    await act(async () => Promise.resolve());
    expect(onExit).not.toHaveBeenCalled();

    renderSplit({ ...props, sessionIds: [] });
    await act(async () => Promise.resolve());
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('does not mount a generically attached provider when an old classification revives an abandoned id, but allows a fresh host apply', async () => {
    vi.useFakeTimers();
    const actualPaneIdsRef = { current: ['s1', 's2'] };
    const reconcileExternalSplitIntentRef: SplitViewBridgeParams['reconcileExternalSplitIntentRef'] =
      { current: undefined };
    const onSplitSessionIdsChange = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-abandoned-classified',
      clientId: 'abandoned-classified-client',
      workspaceCwd: '/repo/primary',
    });
    const renderHarness = (requestedPaneIds: readonly string[]) => {
      act(() =>
        root.render(
          <ControlledSplitHarness
            requestedPaneIds={requestedPaneIds}
            actualPaneIdsRef={actualPaneIdsRef}
            reconcileExternalSplitIntentRef={reconcileExternalSplitIntentRef}
            onSplitSessionIdsChange={onSplitSessionIdsChange}
            onError={vi.fn()}
          />,
        ),
      );
    };
    renderHarness(actualPaneIdsRef.current);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSplitSessionIdsChange).toHaveBeenLastCalledWith([
      's1',
      's2',
      's-abandoned-classified',
    ]);
    await act(async () => {
      vi.advanceTimersByTime(30_001);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(targetDetachCalls('s-abandoned-classified')).toEqual([
      ['s-abandoned-classified', 'abandoned-classified-client'],
    ]);

    let reconciled: string[] | undefined;
    await act(async () => {
      reconciled = reconcileExternalSplitIntentRef.current?.(
        ['s1', 's2', 's-abandoned-classified'],
        ['s1', 's2', 's-abandoned-classified'],
      );
      actualPaneIdsRef.current = reconciled ?? [
        's1',
        's2',
        's-abandoned-classified',
      ];
    });
    expect(reconciled).toEqual(['s1', 's2']);
    renderHarness(actualPaneIdsRef.current);
    expect(
      container.querySelector(
        '[data-provider-session="s-abandoned-classified"]',
      ),
    ).toBeNull();
    expect(targetDetachCalls('s-abandoned-classified')).toHaveLength(1);

    actualPaneIdsRef.current = ['s1', 's2', 's-abandoned-classified'];
    renderHarness(actualPaneIdsRef.current);
    expect(
      container.querySelector(
        '[data-provider-session="s-abandoned-classified"]',
      ),
    ).not.toBeNull();
  });

  it('releases a pending preparation on terminal pagehide, ignores its late callback, and never cleans up for bfcache', async () => {
    const host = createDeferred<void>();
    const onPanesChange = vi.fn();
    const onError = vi.fn();
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-pagehide-preparation',
      clientId: 'pagehide-preparation-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({
      sessionIds: ['s1', 's2'],
      onPanesChange,
      onSessionCreated: () => host.promise,
      onError,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector(
        '[data-provider-session="s-pagehide-preparation"]',
      ),
    ).toBeNull();

    await dispatchPageHide(true);
    expect(targetDetachCalls('s-pagehide-preparation')).toEqual([]);
    await dispatchPageHide(false);
    expect(targetDetachCalls('s-pagehide-preparation')).toEqual([
      [
        's-pagehide-preparation',
        'pagehide-preparation-client',
        { keepalive: true },
      ],
    ]);
    await act(async () => {
      host.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await dispatchPageHide(false);
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(targetDetachCalls('s-pagehide-preparation')).toHaveLength(1);
  });

  it('releases a pending adoption once on terminal pagehide and hands mounted providers a single cleanup owner', async () => {
    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-pagehide-adoption',
      clientId: 'pagehide-adoption-client',
      workspaceCwd: '/repo/primary',
    });
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPanesChange).toHaveBeenCalledOnce();
    await dispatchPageHide(true);
    expect(targetDetachCalls('s-pagehide-adoption')).toEqual([]);
    await dispatchPageHide(false);
    await dispatchPageHide(false);
    expect(targetDetachCalls('s-pagehide-adoption')).toEqual([
      ['s-pagehide-adoption', 'pagehide-adoption-client', { keepalive: true }],
    ]);

    workspaceClient.createOrAttachSession.mockResolvedValueOnce({
      sessionId: 's-pagehide-mounted',
      clientId: 'pagehide-mounted-client',
      workspaceCwd: '/repo/primary',
    });
    function Harness() {
      const [ids, setIds] = React.useState(['s1', 's2']);
      return (
        <I18nProvider language="en">
          <SplitView sessionIds={ids} onPanesChange={setIds} onExit={vi.fn()} />
        </I18nProvider>
      );
    }
    act(() => root.render(<Harness />));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="split-new-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-provider-session="s-pagehide-mounted"]')
          ?.getAttribute('data-clientid'),
      ).toBe('pagehide-mounted-client');
    });
    await dispatchPageHide(false);
    await dispatchPageHide(false);
    expect(targetDetachCalls('s-pagehide-mounted')).toEqual([
      ['s-pagehide-mounted', 'pagehide-mounted-client', { keepalive: true }],
    ]);
  });

  it('rejects raw creation when only the outer session provider marks a custom adapter', async () => {
    connectionState.hasSessionAdapter = true;
    workspaceClient.createOrAttachSession.mockResolvedValue({
      sessionId: 's-adapter-bypass',
      clientId: 'adapter-bypass-client',
      workspaceCwd: '/repo/primary',
    });
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange: vi.fn() });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="split-new-session"]',
    )!;
    expect(trigger.disabled).toBe(true);
    expect(trigger.title).toBe(
      'New panes are not supported for this session host.',
    );

    await act(async () => {
      trigger.disabled = false;
      trigger.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceClient.createOrAttachSession).not.toHaveBeenCalled();
    expect(paneOrder()).toEqual(['s1', 's2']);
  });
});
