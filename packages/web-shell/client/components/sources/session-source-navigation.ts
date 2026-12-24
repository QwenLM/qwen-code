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
  openRemote: ReturnType<typeof useOpenRemoteSession>,
  lockedWorkspaceCwd?: string,
  getHostOpener?: HostSessionSourceOpener,
) {
  return (locator: SessionLocator) => {
    if (!parentSessionId || !owner.isCurrent()) return;
    if (
      locator.scope === 'external' ||
      (locator.scope === 'local' &&
        lockedWorkspaceCwd &&
        lockedWorkspaceCwd !== locator.workspaceCwd)
    ) {
      try {
        const open = getHostOpener?.({ parentSessionId, locator });
        if (!open) return;
        return () => {
          if (owner.isCurrent()) open();
        };
      } catch {
        return undefined;
      }
    }
    return () => {
      if (!owner.isCurrent()) return;
      if (locator.scope === 'local') {
        openLocal(locator.sessionId, locator.workspaceCwd);
      } else {
        openRemote(locator, false, { isCurrent: () => owner.isCurrent() });
      }
    };
  };
}
