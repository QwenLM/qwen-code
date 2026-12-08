/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect } from 'react';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import type { RemoteSessionTarget } from '../components/artifacts/SessionPanel';
import {
  OPEN_REMOTE_SESSION_EVENT,
  type RemoteSessionRequest,
} from '../components/messages/session-link';
import { getDaemonToken } from '../config/daemon';
import { useDaemonTargetOptional } from '../config/daemon-target';
import { readRemoteConnections } from '../config/remote-connections';

/** The workspace path a connection lists for the binding, if it does. */
async function probe(
  origin: string,
  binding: { workspaceId: string; workspaceGeneration: string },
): Promise<string | undefined> {
  const client = new DaemonClient({
    baseUrl: origin,
    token: getDaemonToken(origin),
    // An unreachable connection must not hold up the click.
    fetchTimeoutMs: 5_000,
  });
  try {
    const { workspaces } = await client.capabilities();
    return workspaces?.find(
      (workspace) =>
        workspace.id === binding.workspaceId &&
        workspace.workspaceGeneration === binding.workspaceGeneration,
    )?.cwd;
  } catch {
    return undefined;
  } finally {
    client.dispose();
  }
}

/**
 * The connection that serves a workspace binding, asked fresh: a
 * session id alone never decides, and a cached list may predate a
 * re-registration. The first match answers; only a miss waits for every
 * connection.
 */
export function findRemoteSessionTarget(
  binding: { workspaceId: string; workspaceGeneration: string },
  origins: readonly string[],
): Promise<{ origin: string; workspaceCwd: string } | undefined> {
  return new Promise((resolve) => {
    let pending = origins.length;
    if (pending === 0) resolve(undefined);
    for (const origin of origins) {
      void probe(origin, binding).then((workspaceCwd) => {
        pending -= 1;
        if (workspaceCwd !== undefined) resolve({ origin, workspaceCwd });
        else if (pending === 0) resolve(undefined);
      });
    }
  });
}

/**
 * Opens a session that a linked daemon runs, over this browser's own
 * connection to it, or reports that no connection serves it. A chip calls
 * it; session links reach it as an event.
 */
export function useOpenRemoteSession(
  open: (task: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
    daemonLink: string;
    remote: RemoteSessionTarget;
  }) => void,
  unavailable: (daemonLink: string) => void,
) {
  const daemonTarget = useDaemonTargetOptional();
  const openRemote = useCallback(
    (
      request: Omit<RemoteSessionRequest, 'daemonLink'> & {
        daemonLink?: string;
        label?: string;
      },
    ) => {
      const { daemonLink, sessionId, workspaceId, workspaceGeneration } =
        request;
      if (!daemonLink) return;
      const label = request.label ?? '';
      // From a panel already open on that daemon.
      if (request.origin) {
        if (request.workspaceCwd) {
          open({
            sessionId,
            workspaceCwd: request.workspaceCwd,
            label,
            daemonLink,
            remote: { daemonLink, origin: request.origin, workspaceGeneration },
          });
        }
        return;
      }
      const pageOrigin = window.location.origin;
      const origins = readRemoteConnections();
      if (daemonTarget && daemonTarget.activeOrigin !== pageOrigin) {
        origins.push(pageOrigin);
      }
      // Only origins this page may connect to.
      const reachableOrigins = origins.filter(
        (origin) => daemonTarget?.coversOrigin(origin) === true,
      );
      void (
        workspaceId && workspaceGeneration
          ? findRemoteSessionTarget(
              { workspaceId, workspaceGeneration },
              reachableOrigins,
            )
          : Promise.resolve(undefined)
      ).then((match) =>
        match
          ? open({
              sessionId,
              workspaceCwd: match.workspaceCwd,
              label,
              daemonLink,
              remote: { daemonLink, origin: match.origin, workspaceGeneration },
            })
          : unavailable(daemonLink),
      );
    },
    [daemonTarget, open, unavailable],
  );
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail as
        | Partial<RemoteSessionRequest>
        | undefined;
      if (
        typeof detail?.daemonLink === 'string' &&
        typeof detail.sessionId === 'string'
      ) {
        openRemote(detail as RemoteSessionRequest);
      }
    };
    window.addEventListener(OPEN_REMOTE_SESSION_EVENT, handler);
    return () => window.removeEventListener(OPEN_REMOTE_SESSION_EVENT, handler);
  }, [openRemote]);
  return openRemote;
}
