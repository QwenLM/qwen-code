/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  markSessionCatalogArchived,
  unmarkSessionCatalogArchived,
} from '../../session-catalog/session-catalog-store';
import { isAbsolutePath } from './WorkspaceSection';

export function useTrustedWorkspaceCwds(
  workspaces: readonly DaemonWorkspaceCapability[],
): string[] {
  return useMemo(
    () =>
      workspaces
        .filter(
          (entry) =>
            entry.kind !== 'live' && entry.trusted && isAbsolutePath(entry.cwd),
        )
        .map((entry) => entry.cwd),
    [workspaces],
  );
}

export function markArchived(
  client: DaemonClient,
  sessionId: string,
  workspaceCwd?: string,
): void {
  if (workspaceCwd) {
    markSessionCatalogArchived(client, [sessionId], workspaceCwd);
  }
}

export function unmarkArchived(
  client: DaemonClient,
  sessionId: string,
  workspaceCwd?: string,
): void {
  if (workspaceCwd) {
    unmarkSessionCatalogArchived(client, [sessionId], workspaceCwd);
  }
}

export function recentRowFocusKey(session: {
  workspaceCwd?: string;
  sessionId: string;
}): string {
  return JSON.stringify([session.workspaceCwd, session.sessionId]);
}
