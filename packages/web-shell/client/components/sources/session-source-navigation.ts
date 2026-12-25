import { createContext } from 'react';
import type { DaemonCapabilities, SessionSource } from '@qwen-code/sdk/daemon';
import type { useOpenRemoteSession } from '../../hooks/use-open-remote-session';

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

export function sessionSourceNavigation(
  parentSessionId: string | undefined,
  {
    owner,
    connectionRef,
    workspaceCapabilitiesRef,
  }: {
    owner: { isCurrent(): boolean };
    connectionRef: { readonly current: { workspaceCwd?: string } };
    workspaceCapabilitiesRef: {
      readonly current: Pick<DaemonCapabilities, 'workspaces'> | undefined;
    };
  },
  openLocal: (sessionId: string, workspaceCwd: string) => void,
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
      return () => {
        if (owner.isCurrent() && canOpen())
          openLocal(locator.sessionId, locator.workspaceCwd);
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
