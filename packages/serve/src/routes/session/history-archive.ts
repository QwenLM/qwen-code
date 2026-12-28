/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { changeHistoryArchive } from '../../persisted-session-archive.js';
import type { PersistedWorkspaceHistory } from '../../persisted-workspace-history.js';
import type { SessionArchiveCoordinator } from '../../server/session-archive.js';
import type { WorkspaceRegistry } from '../../workspace-registry.js';

interface HistoryArchiveDeps {
  archiveCoordinator: SessionArchiveCoordinator;
  workspaceRegistry: WorkspaceRegistry;
}

export async function archiveHistorySessions(
  history: PersistedWorkspaceHistory,
  sessionIds: readonly string[],
  deps: HistoryArchiveDeps,
) {
  const { moved, unchanged, ...rest } = await changeHistoryArchive(
    history,
    sessionIds,
    'archived',
    deps.archiveCoordinator,
    deps.workspaceRegistry,
  );
  return {
    internal: false,
    result: { ...rest, archived: moved, alreadyArchived: unchanged },
  };
}

export async function unarchiveHistorySessions(
  history: PersistedWorkspaceHistory,
  sessionIds: readonly string[],
  deps: HistoryArchiveDeps,
) {
  const { moved, unchanged, ...rest } = await changeHistoryArchive(
    history,
    sessionIds,
    'active',
    deps.archiveCoordinator,
    deps.workspaceRegistry,
  );
  return {
    internal: false,
    result: { ...rest, unarchived: moved, alreadyActive: unchanged },
  };
}
