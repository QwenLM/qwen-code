import { createContext } from 'react';
import type { SessionSource } from '@qwen-code/sdk/daemon';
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
  owner: { isCurrent(): boolean },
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
      return () => {
        if (owner.isCurrent())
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
