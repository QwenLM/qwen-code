/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import {
  DaemonClient,
  type DaemonSessionSubSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { RemoteSessionTarget } from '../components/artifacts/SessionPanel';
import { getDaemonToken } from '../config/daemon';
import { useDaemonTargetOptional } from '../config/daemon-target';
import { readRemoteConnections } from '../config/remote-connections';

/**
 * The connection that serves a workspace binding, asked fresh: a
 * session id alone never decides, and a cached list may predate a
 * re-registration.
 */
export async function findRemoteSessionTarget(
  binding: { workspaceId: string; workspaceGeneration: string },
  origins: readonly string[],
): Promise<RemoteSessionTarget | undefined> {
  const matches = await Promise.all(
    origins.map(async (origin) => {
      const client = new DaemonClient({
        baseUrl: origin,
        token: getDaemonToken(origin),
        // An unreachable connection must not hold up the click.
        fetchTimeoutMs: 5_000,
      });
      try {
        const { workspaces } = await client.capabilities();
        return workspaces?.some(
          (workspace) =>
            workspace.id === binding.workspaceId &&
            workspace.workspaceGeneration === binding.workspaceGeneration,
        )
          ? origin
          : undefined;
      } catch {
        return undefined;
      } finally {
        client.dispose();
      }
    }),
  );
  const origin = matches.find((match) => match !== undefined);
  return origin
    ? { origin, workspaceGeneration: binding.workspaceGeneration }
    : undefined;
}

/**
 * Opens a sub-session that a linked daemon runs, over this browser's own
 * connection to it, or reports that no connection serves it.
 */
export function useOpenRemoteSession(
  open: (
    task: DaemonSessionSubSessionTaskStatus & { remote: RemoteSessionTarget },
  ) => void,
  unavailable: (daemonLink: string) => void,
) {
  const daemonTarget = useDaemonTargetOptional();
  return useCallback(
    (task: DaemonSessionSubSessionTaskStatus) => {
      const { daemonLink, workspaceId, workspaceGeneration } = task;
      if (!daemonLink) return;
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
      ).then((remote) =>
        remote ? open({ ...task, remote }) : unavailable(daemonLink),
      );
    },
    [daemonTarget, open, unavailable],
  );
}
