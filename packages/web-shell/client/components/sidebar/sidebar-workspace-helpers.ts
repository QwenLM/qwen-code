/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  markSessionCatalogArchived,
  unmarkSessionCatalogArchived,
} from '../../session-catalog/session-catalog-store';
import { isAbsolutePath } from './WorkspaceSection';

export function trustedNonLiveWorkspaceCwds(
  workspaces: readonly DaemonWorkspaceCapability[],
): string[] {
  return workspaces
    .filter(
      (entry) =>
        entry.kind !== 'live' && entry.trusted && isAbsolutePath(entry.cwd),
    )
    .map((entry) => entry.cwd);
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
