/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import type { DaemonLogger } from '../daemon-logger.js';
import { sendUntrustedWorkspaceResponse } from '../workspace-route-runtime.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';

export function sendAmbiguousSessionOwnerResponse(
  res: Response,
  route: string,
  sessionId: string,
  runtimes: readonly WorkspaceRuntime[],
  daemonLog?: DaemonLogger,
  details?: Record<string, unknown>,
): void {
  const workspaceIds = runtimes.map((runtime) => runtime.workspaceId);
  daemonLog?.warn('session routing failed', {
    route,
    resolutionKind: 'ambiguous',
    sessionId,
    workspaceIds,
    ...details,
  });
  res.status(500).json({
    error: `Session owner is ambiguous for "${sessionId}"`,
    code: 'ambiguous_session_owner',
    sessionId,
    route,
    ...(runtimes.every((runtime) => !isInternalWorkspaceRuntime(runtime))
      ? { workspaceIds }
      : {}),
  });
}

export function sendUntrustedSessionOwnerResponse(
  res: Response,
  route: string,
  sessionId: string,
  runtime: WorkspaceRuntime,
  daemonLog?: DaemonLogger,
): void {
  daemonLog?.warn('session routing failed', {
    route,
    resolutionKind: 'untrusted_workspace',
    sessionId,
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
  });
  sendUntrustedWorkspaceResponse(res, {
    sessionId,
    workspaceCwd: runtime.workspaceCwd,
    workspaceId: runtime.workspaceId,
  });
}

export function sendSessionWorkspaceConflictResponse(
  res: Response,
  route: string,
  sessionId: string,
  runtime: Pick<
    WorkspaceRuntime,
    'workspaceCwd' | 'workspaceId' | 'provenance'
  >,
  liveRuntime: Pick<
    WorkspaceRuntime,
    'workspaceCwd' | 'workspaceId' | 'provenance'
  >,
  daemonLog?: DaemonLogger,
  includeWorkspaceDetails = true,
): void {
  daemonLog?.warn('session routing failed', {
    route,
    resolutionKind: 'workspace_conflict',
    sessionId,
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    liveWorkspaceId: liveRuntime.workspaceId,
    liveWorkspaceCwd: liveRuntime.workspaceCwd,
  });
  res.status(409).json({
    error: `Session "${sessionId}" is already live or restoring in another workspace runtime.`,
    code: 'session_workspace_conflict',
    sessionId,
    ...(includeWorkspaceDetails &&
    !isInternalWorkspaceRuntime(runtime) &&
    !isInternalWorkspaceRuntime(liveRuntime)
      ? {
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
          liveWorkspaceId: liveRuntime.workspaceId,
          liveWorkspaceCwd: liveRuntime.workspaceCwd,
        }
      : {}),
  });
}
