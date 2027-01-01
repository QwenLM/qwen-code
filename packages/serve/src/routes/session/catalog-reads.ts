/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, Response } from 'express';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  canReadHistorySession,
  recheckHistoryRows,
  type PersistedWorkspaceHistory,
} from '../../persisted-workspace-history.js';
import {
  isBridgeSessionRetirementFenced,
  listWorkspaceSessionsForResponse,
  searchWorkspaceSessionsForResponse,
  type ListWorkspaceSessionsOptions,
} from '../../server/session-list.js';
import {
  sendSessionListBody,
  sessionListBody,
} from '../../server/session-list-etag.js';
import { resolveRuntimeWorktreeRootSetting } from '../../server/worktree-root.js';
import type { WorkspaceRuntime } from '../../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../../workspace-runtime-storage.js';

export function isReadOnlyWorkspaceInspection(
  runtime: WorkspaceRuntime,
): boolean {
  return !runtime.primary && !runtime.trusted;
}

export function runWorkspaceInspectionWithLogPolicy<T>(
  runtime: WorkspaceRuntime,
  read: () => Promise<T>,
): Promise<T> {
  const readInRuntime = () => runWithWorkspaceRuntimeStorage(runtime, read);
  return isReadOnlyWorkspaceInspection(runtime)
    ? runWithoutDebugLogSession(readInRuntime)
    : readInRuntime();
}

export async function sendHistorySessionList(
  req: Request,
  res: Response,
  history: PersistedWorkspaceHistory,
  options: ListWorkspaceSessionsOptions,
  signal: AbortSignal,
) {
  const archiveState = options.archiveState ?? 'active';
  const result = await runWithoutDebugLogSession(() =>
    listWorkspaceSessionsForResponse(undefined, history.workspaceCwd, options, {
      includeSession: (id) => canReadHistorySession(history, id, archiveState),
      mergeLive: false,
      allowSidecarWrite: false,
      runtimeBaseDir: history.sessionRuntimeBaseDir,
      signal,
    }),
  );
  result.sessions = await recheckHistoryRows(
    history,
    result.sessions,
    (row) => row.sessionId,
    archiveState,
  );
  if (!res.destroyed) {
    sendSessionListBody(
      res,
      req.header('if-none-match'),
      sessionListBody(result),
    );
  }
}

export async function searchCatalogSessions(
  runtime: WorkspaceRuntime | PersistedWorkspaceHistory,
  query: string,
  maxResults: number | undefined,
  signal: AbortSignal,
) {
  const read = () =>
    searchWorkspaceSessionsForResponse(
      runtime.workspaceCwd,
      query,
      { maxResults },
      {
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        signal,
        ...('bridge' in runtime
          ? {
              allowSidecarWrite: runtime.trusted,
              worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
              isSessionRetirementFenced: (id: string) =>
                isBridgeSessionRetirementFenced(runtime.bridge, id),
            }
          : {
              mergeLive: false,
              allowSidecarWrite: false,
              includeSession: (id: string) =>
                canReadHistorySession(runtime, id, 'active'),
            }),
      },
    );
  if ('bridge' in runtime) {
    return runWorkspaceInspectionWithLogPolicy(runtime, read);
  }
  const result = await runWithoutDebugLogSession(read);
  result.results = await recheckHistoryRows(
    runtime,
    result.results,
    (hit) => hit.session.sessionId,
    'active',
  );
  return result;
}
