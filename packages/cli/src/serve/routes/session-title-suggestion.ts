/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  SessionConflictError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
} from '@qwen-code/serve/support/config/session-id.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { SendBridgeError } from '../server/error-response.js';
import { parseClientIdHeader } from '../server/request-helpers.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParamAsync,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import { requirePrimarySessionRuntime } from './session-runtime.js';

export interface SessionTitleSuggestionRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
}

function sendInvalidSessionId(res: Response): void {
  res.status(400).json({
    error: '`sessionId` must be a valid session id',
    code: 'invalid_session_id',
  });
}

function sendAmbiguousOwner(
  res: Response,
  route: string,
  sessionId: string,
  runtimes: readonly WorkspaceRuntime[],
  daemonLog?: DaemonLogger,
): void {
  const workspaceIds = runtimes.map((runtime) => runtime.workspaceId);
  daemonLog?.warn('session routing failed', {
    route,
    resolutionKind: 'ambiguous',
    sessionId,
    workspaceIds,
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

function sendWorkspaceConflict(
  res: Response,
  route: string,
  sessionId: string,
  runtime: WorkspaceRuntime,
  liveRuntime: WorkspaceRuntime,
  daemonLog?: DaemonLogger,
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
    ...(!isInternalWorkspaceRuntime(runtime) &&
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

function resolveSessionIdParam(req: Request, res: Response): string | null {
  const raw = req.params['id'] ?? '';
  const sessionId = normalizeSessionIdForLookup(raw);
  if (!sessionId || !isValidSessionId(sessionId)) {
    sendInvalidSessionId(res);
    return null;
  }
  return sessionId;
}

/**
 * Registers AI session-title suggestion routes:
 * - `POST /session/:id/title/suggest` (`live-session-owner` with
 *   `legacy-primary` persisted active/archived fallback)
 * - `POST /workspaces/:workspace/session/:id/title/suggest`
 *   (`selected-runtime` / `persisted-workspace`; never falls back to primary)
 */
export function registerSessionTitleSuggestionRoutes(
  app: Application,
  deps: SessionTitleSuggestionRouteDeps,
): void {
  const {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
  } = deps;

  const captureRuntimeGenerationAssertion = (
    runtime: WorkspaceRuntime,
  ): (() => void) | undefined => {
    const registeredGeneration = workspaceRegistry.getManagedEntryByWorkspaceId(
      runtime.workspaceId,
    )?.current;
    const guard =
      registeredGeneration?.runtime === runtime
        ? registeredGeneration.guard
        : runtime.generationGuard;
    return guard ? () => guard.assertOpen() : undefined;
  };

  const isLiveSession = (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): boolean => {
    try {
      runtime.bridge.getSessionSummary(sessionId);
      return true;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return false;
      throw err;
    }
  };

  const executeSuggestion = async (
    runtime: WorkspaceRuntime,
    sessionId: string,
    clientId: string | undefined,
    res: Response,
    route: string,
  ): Promise<void> => {
    if (!runtime.bridge.suggestSessionTitle) {
      res.status(501).json({
        error: 'Session title suggestion is not supported by this runtime',
        code: 'not_implemented',
      });
      return;
    }

    const assertCurrent = captureRuntimeGenerationAssertion(runtime);
    const abortController = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once('close', onClose);

    try {
      await archiveCoordinator.runSharedMany([sessionId], async () => {
        assertCurrent?.();
        const isLive = isLiveSession(runtime, sessionId);
        let archiveState: 'active' | 'archived' | undefined;
        if (!isLive) {
          const location = await runWithWorkspaceRuntimeStorage(runtime, () =>
            createWorkspaceRuntimeSessionService(runtime).getSessionLocation(
              sessionId,
            ),
          );
          assertCurrent?.();
          if (location === 'conflict') {
            throw new SessionConflictError(sessionId);
          }
          if (!location) {
            throw new SessionNotFoundError(sessionId);
          }
          archiveState = location;
        }
        const result = await runtime.bridge.suggestSessionTitle!(
          sessionId,
          {
            ...(archiveState !== undefined ? { archiveState } : {}),
            signal: abortController.signal,
          },
          clientId !== undefined ? { clientId } : undefined,
        );
        if (abortController.signal.aborted || res.writableEnded) return;
        assertCurrent?.();
        res.status(200).json(result);
      });
    } catch (err) {
      if (abortController.signal.aborted || res.writableEnded) return;
      if (isGenerationClosedError(err)) {
        sendGenerationClosedError(res, err);
        return;
      }
      sendBridgeError(res, err, { route, sessionId });
    } finally {
      res.off('close', onClose);
    }
  };

  app.post(
    '/session/:id/title/suggest',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /session/:id/title/suggest';
      const sessionId = resolveSessionIdParam(req, res);
      if (!sessionId) return;
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;

      let runtime: WorkspaceRuntime | undefined;
      if (workspaceRegistry.listAllEntries().length === 1) {
        runtime = requirePrimarySessionRuntime(workspaceRegistry, res);
      } else {
        const resolution = workspaceRegistry.resolveLiveSessionOwner(sessionId);
        if (resolution.kind === 'unavailable') {
          sendWorkspaceRuntimeUnavailable(res);
          return;
        }
        if (resolution.kind === 'ambiguous') {
          sendAmbiguousOwner(
            res,
            route,
            sessionId,
            resolution.runtimes,
            daemonLog,
          );
          return;
        }
        if (resolution.kind === 'found') {
          const owner = resolution.runtime;
          setDaemonTelemetryWorkspace(res, owner.workspaceCwd);
          if (!owner.primary && !owner.trusted) {
            sendUntrustedWorkspaceResponse(res, {
              sessionId,
              workspaceCwd: owner.workspaceCwd,
              workspaceId: owner.workspaceId,
            });
            return;
          }
          runtime = owner;
        } else {
          runtime = requirePrimarySessionRuntime(workspaceRegistry, res);
        }
      }
      if (!runtime) return;

      await executeSuggestion(runtime, sessionId, clientId, res, route);
    },
  );

  app.post(
    '/workspaces/:workspace/session/:id/title/suggest',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/session/:id/title/suggest';
      const sessionId = resolveSessionIdParam(req, res);
      if (!sessionId) return;
      const runtime = await resolveWorkspaceRuntimeFromParamAsync(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);

      const liveOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
      if (liveOwner.kind === 'unavailable') {
        sendWorkspaceRuntimeUnavailable(res);
        return;
      }
      if (liveOwner.kind === 'ambiguous') {
        sendAmbiguousOwner(
          res,
          route,
          sessionId,
          liveOwner.runtimes,
          daemonLog,
        );
        return;
      }
      if (
        liveOwner.kind === 'found' &&
        liveOwner.runtime.workspaceId !== runtime.workspaceId
      ) {
        sendWorkspaceConflict(
          res,
          route,
          sessionId,
          runtime,
          liveOwner.runtime,
          daemonLog,
        );
        return;
      }

      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;

      await executeSuggestion(runtime, sessionId, clientId, res, route);
    },
  );
}
