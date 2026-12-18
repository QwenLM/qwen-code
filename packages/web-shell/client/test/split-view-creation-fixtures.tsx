/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { vi } from 'vitest';
import {
  createInFlightSessionGuard,
  createSessionPageHideState,
  registerSessionPageHideRelease,
} from '../daemon/session/session-event-stream';

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface SplitViewCreationMockBindings {
  getConnectionState: () => any;
  getSessionsState: () => any[];
  getOtherSessionsState: () => any[];
  getWorkspaceClient: () => SplitViewCreationWorkspaceClient;
  getReloadPrimaryMock: () => ReturnType<typeof vi.fn>;
  getReloadOtherMock: () => ReturnType<typeof vi.fn>;
  getPaneSessionConnection?: (sessionId: string | undefined) => any;
}

export interface SplitViewCreationWorkspaceClient {
  baseUrl?: string;
  token?: string;
  getStandaloneSession: ReturnType<typeof vi.fn>;
  createOrAttachSession: ReturnType<typeof vi.fn>;
  detachSession: ReturnType<typeof vi.fn>;
}

export function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function makeSession(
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

export function createSplitViewCreationState() {
  return {
    connectionState: {
      sessionId: 's1',
      workspaceCwd: '/repo/primary',
      capabilities: {
        features: [] as string[],
        workspaces: [
          {
            id: 'ws-primary',
            cwd: '/repo/primary',
            primary: true,
            trusted: true,
          },
        ],
      },
    },
    sessionsState: [
      makeSession('s1', 'One'),
      makeSession('s2', 'Two'),
      makeSession('s3', 'Three'),
      makeSession('s4', 'Four'),
      makeSession('s5', 'Five'),
      makeSession('s6', 'Six'),
    ],
    otherSessionsState: [] as any[],
    workspaceClient: {
      getStandaloneSession: vi.fn().mockRejectedValue(new Error('not found')),
      createOrAttachSession: vi.fn(),
      detachSession: vi.fn().mockResolvedValue(undefined),
    },
  };
}

let providerAttachmentBarrier:
  | ReturnType<typeof createDeferred<void>>
  | undefined;

export function deferProviderAttachment() {
  providerAttachmentBarrier = createDeferred<void>();
  return providerAttachmentBarrier;
}

export function resetProviderAttachment() {
  providerAttachmentBarrier = undefined;
}

const PaneSessionContext = React.createContext<string | undefined>(undefined);

export function createDaemonReactSdkMock(
  bindings: Pick<
    SplitViewCreationMockBindings,
    'getConnectionState' | 'getWorkspaceClient'
  >,
) {
  return {
    DaemonSessionProvider: (props: any) => {
      const lifecycle = React.useMemo(() => {
        const candidateSession = {
          sessionId: props.sessionId,
          clientId: props.clientId,
          detach: (opts?: { keepalive?: boolean }) =>
            bindings
              .getWorkspaceClient()
              .detachSession(props.sessionId, props.clientId, opts),
        };
        const adapterOwnedSessions = new WeakSet<object>();
        adapterOwnedSessions.add(candidateSession);
        return {
          candidateSession,
          sessionRef: {
            current: undefined as typeof candidateSession | undefined,
          },
          teardownRef: {
            current: createSessionPageHideState(
              bindings.getWorkspaceClient().baseUrl,
              bindings.getWorkspaceClient().token,
            ),
          },
          eventStreamRef: { current: undefined },
          reconnectAbortRef: { current: undefined },
          pendingSessionLoadRef: { current: undefined },
          adapterOwnedSessions,
        };
      }, [props.clientId, props.sessionId]);
      React.useEffect(() => {
        const { candidateSession, sessionRef, teardownRef } = lifecycle;
        let cancelled = false;
        const attach = () => {
          if (cancelled) return;
          sessionRef.current = candidateSession;
          createInFlightSessionGuard(
            teardownRef.current,
            lifecycle.adapterOwnedSessions,
          ).attach(candidateSession);
        };
        const barrier = providerAttachmentBarrier;
        if (barrier) {
          void barrier.promise.then(attach);
        } else {
          attach();
        }
        const release = registerSessionPageHideRelease(lifecycle);
        return () => {
          cancelled = true;
          release();
        };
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
    useConnection: () => bindings.getConnectionState(),
    useWorkspace: () => ({
      client: bindings.getWorkspaceClient(),
      baseUrl: bindings.getWorkspaceClient().baseUrl,
      token: bindings.getWorkspaceClient().token,
      capabilities: bindings.getConnectionState().capabilities,
      workspaceCwd: bindings.getConnectionState().workspaceCwd,
    }),
    useSession: () => {
      const sessionId = React.useContext(PaneSessionContext);
      return {
        connection: bindings.getPaneSessionConnection?.(sessionId) ?? {
          status: 'connected',
          sessionId,
          error: undefined,
        },
      };
    },
  };
}

export function createUseScopedSessionsMock(
  bindings: Pick<
    SplitViewCreationMockBindings,
    'getSessionsState' | 'getReloadPrimaryMock'
  >,
) {
  return {
    useScopedSessions: () => {
      const [settled, setSettled] = React.useState(false);
      const [sessions, setSessions] = React.useState<any[]>(() =>
        bindings.getSessionsState(),
      );
      React.useEffect(() => {
        setSettled(true);
        setSessions([...bindings.getSessionsState()]);
      }, []);
      const reload = React.useCallback(async () => {
        bindings.getReloadPrimaryMock()();
        setSessions([...bindings.getSessionsState()]);
        return bindings.getSessionsState();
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
  };
}

export function createUseOtherWorkspaceSessionsMock(
  bindings: Pick<
    SplitViewCreationMockBindings,
    'getOtherSessionsState' | 'getReloadOtherMock'
  >,
) {
  return {
    useOtherWorkspaceSessions: () => ({
      sessions: bindings.getOtherSessionsState(),
      loading: false,
      queriedCwds: Array.from(
        new Set(
          bindings
            .getOtherSessionsState()
            .map((session) => session.workspaceCwd),
        ),
      ),
      notReadyCwds: [],
      reload: React.useCallback(async () => {
        bindings.getReloadOtherMock()();
      }, []),
    }),
  };
}

export function createChatPaneMock() {
  return {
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
          <button
            type="button"
            data-testid="pane-close"
            onClick={props.onClose}
          >
            close
          </button>
        </section>
      );
    },
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
