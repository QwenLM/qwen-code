import { createContext } from 'react';
import type { SessionSource } from '@qwen-code/sdk/daemon';
import { openRemoteSession, openSessionLink } from '../messages/session-link';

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
      const { sessionId } = locator;
      if (locator.scope === 'local') {
        openSessionLink(
          `${sessionId}?${new URLSearchParams({ workspace: locator.workspaceCwd })}`,
        );
      } else {
        const { daemonLink, workspaceId, workspaceGeneration } = locator;
        openRemoteSession({
          sessionId,
          daemonLink,
          workspaceId,
          workspaceGeneration,
        });
      }
    };
  };
}
