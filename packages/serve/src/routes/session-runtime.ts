/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import type { DaemonLogger } from '../daemon-logger.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  sendUntrustedWorkspaceResponse,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import { sendAmbiguousSessionOwnerResponse } from './session-routing-errors.js';

export function requirePrimarySessionRuntime(
  workspaceRegistry: WorkspaceRegistry,
  res: Response,
): WorkspaceRuntime | undefined {
  const entry = workspaceRegistry.primaryEntry;
  const runtime = entry.state === 'active' ? entry.current?.runtime : undefined;
  if (runtime) {
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    return runtime;
  }
  sendWorkspaceRuntimeUnavailable(res, entry);
  return undefined;
}

export function requireSessionRuntime(opts: {
  sessionId: string;
  route: string;
  res: Response;
  workspaceRegistry: WorkspaceRegistry;
  daemonLog?: DaemonLogger;
  details?: Record<string, unknown>;
  /**
   * When the session is not live in any workspace, fall back to the primary
   * runtime so the caller can inspect persisted active/archived storage.
   * Defaults to false (strict live lookup returns 404).
   */
  allowPersistedPrimaryFallback?: boolean;
  /** Also verify the live session when there is a single workspace. */
  requireLiveOwner?: boolean;
}): WorkspaceRuntime | undefined {
  const {
    sessionId,
    route,
    res,
    workspaceRegistry,
    daemonLog,
    details = {},
    allowPersistedPrimaryFallback = false,
  } = opts;
  if (
    !opts.requireLiveOwner &&
    workspaceRegistry.listAllEntries().length === 1
  ) {
    return requirePrimarySessionRuntime(workspaceRegistry, res);
  }

  const resolution = workspaceRegistry.resolveLiveSessionOwner(sessionId);
  if (resolution.kind === 'unavailable') {
    daemonLog?.warn('session routing failed', {
      route,
      resolutionKind: 'workspace_runtime_unavailable',
      sessionId,
      ...details,
    });
    sendWorkspaceRuntimeUnavailable(res);
    return undefined;
  }
  if (resolution.kind === 'found') {
    const runtime = resolution.runtime;
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    if (!runtime.primary && !runtime.trusted) {
      daemonLog?.warn('session routing failed', {
        route,
        resolutionKind: 'untrusted_workspace',
        sessionId,
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        ...details,
      });
      sendUntrustedWorkspaceResponse(res, {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
      });
      return undefined;
    }
    return runtime;
  }

  if (resolution.kind === 'not_found') {
    if (
      allowPersistedPrimaryFallback ||
      workspaceRegistry.primaryEntry.state !== 'active' ||
      !workspaceRegistry.primaryEntry.current
    ) {
      return requirePrimarySessionRuntime(workspaceRegistry, res);
    }
    daemonLog?.warn('session routing failed', {
      route,
      resolutionKind: 'not_found',
      sessionId,
      ...details,
    });
    res.status(404).json({
      error: `No session with id "${sessionId}"`,
      code: 'session_not_found',
      sessionId,
    });
    return undefined;
  }

  sendAmbiguousSessionOwnerResponse(
    res,
    route,
    sessionId,
    resolution.runtimes,
    daemonLog,
    details,
  );
  return undefined;
}
