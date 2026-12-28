import { createContext, useLayoutEffect, useMemo, useRef } from 'react';
import type {
  DaemonCapabilities,
  DaemonSessionClient,
  SessionSource,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonProductSessionContext,
  DaemonSessionActions,
} from '../../daemon/session/types';
import type { useOpenRemoteSession } from '../../hooks/use-open-remote-session';
import type { SettingsScope } from '../../utils/navigationUrl';

export type SessionLocator = Extract<
  SessionSource['locator'],
  { type: 'session' }
>;

export type HostSessionSourceOpener = (request: {
  parentSessionId: string;
  locator: Exclude<SessionLocator, { scope: 'remote' }>;
}) => (() => void) | undefined;

export const SessionSourceNavigation = createContext<
  (locator: SessionLocator) => (() => void) | undefined
>(() => undefined);

interface SessionSourceContext {
  owner: { isCurrent(): boolean };
  connectionRef: { readonly current: { workspaceCwd?: string } };
  workspaceCapabilitiesRef: {
    readonly current: Pick<DaemonCapabilities, 'workspaces'> | undefined;
  };
}

export function sessionSourceNavigation(
  parentSessionId: string | undefined,
  { owner, connectionRef, workspaceCapabilitiesRef }: SessionSourceContext,
  openLocal: (
    sessionId: string,
    workspaceCwd: string,
    isCurrent: () => boolean,
  ) => void,
  openRemote: ReturnType<typeof useOpenRemoteSession> | undefined,
  lockedWorkspaceCwd?: string,
  getHostOpener?: HostSessionSourceOpener,
) {
  return (locator: SessionLocator) => {
    if (!parentSessionId || !owner.isCurrent()) return;
    if (locator.scope === 'remote') {
      if (!openRemote || lockedWorkspaceCwd) return;
      const { sessionId, daemonLink, workspaceId, workspaceGeneration } =
        locator;
      return () => {
        if (!owner.isCurrent()) return;
        openRemote(
          { sessionId, daemonLink, workspaceId, workspaceGeneration },
          false,
          { isCurrent: () => owner.isCurrent() },
        );
      };
    }
    if (
      locator.scope === 'local' &&
      (!lockedWorkspaceCwd || lockedWorkspaceCwd === locator.workspaceCwd)
    ) {
      const canOpen = () => {
        const catalog = workspaceCapabilitiesRef.current?.workspaces;
        return catalog === undefined
          ? locator.workspaceCwd === connectionRef.current.workspaceCwd
          : catalog.some(
              (entry) => entry.cwd === locator.workspaceCwd && entry.trusted,
            );
      };
      if (!canOpen()) return;
      const isCurrent = () => owner.isCurrent() && canOpen();
      return () => {
        if (isCurrent())
          openLocal(locator.sessionId, locator.workspaceCwd, isCurrent);
      };
    }
    const resolve = () => {
      try {
        return getHostOpener?.({ parentSessionId, locator });
      } catch {
        return undefined;
      }
    };
    if (!resolve()) return;
    return () => {
      if (owner.isCurrent()) resolve()?.();
    };
  };
}

export function useSessionSourceNavigation({
  parentSessionId,
  view: [mainView, activePanel, managedMode, routeRevision],
  settingsView,
  settingsWorkspace,
  context: { owner, connectionRef, workspaceCapabilitiesRef },
  prepareSessionLoad,
  openSession,
  openRemote,
  lockedWorkspaceCwd,
  lockedWorkspaceCwdRef,
  getHostOpener,
  sessionOpenInvocationRef,
  isKnownLiveWorkspaceCwd,
  reportError,
}: {
  parentSessionId: string | undefined;
  view: readonly [
    mainView: string,
    activePanel: string | null,
    managedMode: boolean,
    routeRevision: number | undefined,
  ];
  settingsView: readonly [string | undefined, SettingsScope | undefined];
  settingsWorkspace: string | undefined;
  context: SessionSourceContext;
  prepareSessionLoad: DaemonSessionActions['prepareSessionLoad'];
  openSession: (
    sessionId: string,
    workspaceCwd: string,
    context: DaemonProductSessionContext,
    restoredSession: DaemonSessionClient,
  ) => void;
  openRemote: ReturnType<typeof useOpenRemoteSession> | undefined;
  lockedWorkspaceCwd?: string;
  lockedWorkspaceCwdRef: { readonly current: string | undefined };
  getHostOpener?: HostSessionSourceOpener;
  sessionOpenInvocationRef: { readonly current: number };
  isKnownLiveWorkspaceCwd: (cwd: string) => boolean;
  reportError: (error: unknown, fallback: string) => void;
}) {
  const pending = useRef(new Map<string, 'loading' | Promise<void>>());
  const latest = useRef<{ key?: string; isCurrent(): boolean } | undefined>(
    undefined,
  );
  const [settingsCategory, settingsScope] =
    activePanel === 'settings' ? settingsView : [];
  const settingsWorkspaceCwd =
    activePanel === 'settings' ? settingsWorkspace : undefined;
  useLayoutEffect(
    () => () => {
      latest.current = undefined;
    },
    [
      parentSessionId,
      mainView,
      activePanel,
      managedMode,
      routeRevision,
      settingsCategory,
      settingsScope,
      settingsWorkspaceCwd,
      lockedWorkspaceCwd,
    ],
  );

  return useMemo(() => {
    const openRemoteSource:
      | ReturnType<typeof useOpenRemoteSession>
      | undefined = openRemote
      ? (request, toggle, options) => {
          const invocation = sessionOpenInvocationRef.current;
          const isAvailable = () =>
            sessionOpenInvocationRef.current === invocation &&
            !lockedWorkspaceCwdRef.current &&
            options?.isCurrent?.() !== false;
          if (!isAvailable()) return;
          const entry = { isCurrent: isAvailable };
          latest.current = entry;
          openRemote(request, toggle, {
            ...options,
            isCurrent: () => latest.current === entry && entry.isCurrent(),
          });
        }
      : undefined;
    const resolveHostOpener: HostSessionSourceOpener | undefined = getHostOpener
      ? (request) => {
          const opener = getHostOpener(request);
          if (!opener) return undefined;
          return () => {
            latest.current = undefined;
            opener();
          };
        }
      : undefined;
    return sessionSourceNavigation(
      parentSessionId,
      { owner, connectionRef, workspaceCapabilitiesRef },
      async (sessionId, workspaceCwd, isAvailable) => {
        const invocation = sessionOpenInvocationRef.current;
        const key = JSON.stringify([
          invocation,
          parentSessionId,
          workspaceCwd,
          sessionId,
        ]);
        const request = {
          key,
          isCurrent: () =>
            sessionOpenInvocationRef.current === invocation &&
            (!lockedWorkspaceCwdRef.current ||
              lockedWorkspaceCwdRef.current === workspaceCwd) &&
            isAvailable(),
        };
        latest.current = request;
        const previous = pending.current.get(key);
        if (previous === 'loading') return;
        if (previous) {
          await previous;
          if (latest.current !== request || !request.isCurrent()) return;
        }
        pending.current.set(key, 'loading');
        const isCurrent = () =>
          latest.current?.key === key && latest.current.isCurrent();
        let prepared:
          | Awaited<ReturnType<typeof prepareSessionLoad>>
          | undefined;
        try {
          const context = isKnownLiveWorkspaceCwd(workspaceCwd)
            ? ({ kind: 'live' } as const)
            : ({ kind: 'workspace', cwd: workspaceCwd } as const);
          prepared = await prepareSessionLoad(sessionId, context);
          if (!isCurrent()) return;
          openSession(sessionId, workspaceCwd, context, prepared.session);
          prepared = undefined;
        } catch (error) {
          if (isCurrent()) reportError(error, 'Failed to open session');
        } finally {
          if (prepared) {
            const release = prepared.discard().finally(() => {
              pending.current.delete(key);
            });
            pending.current.set(key, release);
            await release;
          } else {
            pending.current.delete(key);
          }
        }
      },
      openRemoteSource,
      lockedWorkspaceCwd,
      resolveHostOpener,
    );
  }, [
    parentSessionId,
    owner,
    connectionRef,
    workspaceCapabilitiesRef,
    prepareSessionLoad,
    openSession,
    openRemote,
    lockedWorkspaceCwd,
    lockedWorkspaceCwdRef,
    getHostOpener,
    sessionOpenInvocationRef,
    isKnownLiveWorkspaceCwd,
    reportError,
  ]);
}
