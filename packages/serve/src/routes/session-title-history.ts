/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import {
  SessionConflictError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
} from '../support/config/session-id.js';
import type { SendBridgeError } from '../server/error-response.js';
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
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  sendAmbiguousSessionOwnerResponse,
  sendSessionWorkspaceConflictResponse,
} from './session-routing-errors.js';
import { requireSessionRuntime } from './session-runtime.js';
import { captureRuntimeGenerationAssertion } from './runtime-generation-assertion.js';
import { isClientDisconnected } from '../server/client-disconnect.js';
import type { DaemonLogger } from '../daemon-logger.js';

export interface SessionTitleHistoryRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
}

function sendInvalidSessionId(res: Response): void {
  res.status(400).json({
    error: '`sessionId` must be a valid session id',
    code: 'invalid_session_id',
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

function parseArchivedFilter(
  req: Request,
  res: Response,
): { ok: true; value: boolean | undefined } | { ok: false } {
  const raw = req.query['archived'];
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === 'true' || raw === '1') return { ok: true, value: true };
  if (raw === 'false' || raw === '0') return { ok: true, value: false };
  res.status(400).json({
    error: '`archived` must be a boolean (`true` or `false`)',
    code: 'invalid_request',
  });
  return { ok: false };
}

/**
 * Registers session title-history lookup routes:
 * - `GET /session/:id/title/history` (`live-session-owner` with
 *   `legacy-primary` persisted active/archived fallback)
 * - `GET /workspaces/:workspace/session/:id/title/history`
 *   (`selected-runtime` / `persisted-workspace`; never falls back to primary)
 */
export function registerSessionTitleHistoryRoutes(
  app: Application,
  deps: SessionTitleHistoryRouteDeps,
): void {
  const { workspaceRegistry, archiveCoordinator, sendBridgeError, daemonLog } =
    deps;

  async function handleHistory(
    req: Request,
    res: Response,
    runtime: WorkspaceRuntime,
    sessionId: string,
    route: string,
  ): Promise<void> {
    const assertCurrent = captureRuntimeGenerationAssertion(
      workspaceRegistry,
      runtime,
    );
    const controller = new AbortController();
    const onClose = () => {
      if (isClientDisconnected(res)) {
        controller.abort();
      }
    };
    res.once('close', onClose);
    if (isClientDisconnected(res)) {
      controller.abort();
    }

    try {
      if (Object.keys(req.query).some((key) => key !== 'archived')) {
        res.status(400).json({
          error: 'The request query contains unknown fields.',
          code: 'invalid_request',
        });
        return;
      }
      const parsedArchived = parseArchivedFilter(req, res);
      if (!parsedArchived.ok) return;
      const archivedParam = parsedArchived.value;
      const result = await archiveCoordinator.runSharedMany(
        [sessionId],
        async () => {
          assertCurrent?.();
          return await runWithWorkspaceRuntimeStorage(runtime, async () => {
            const service = createWorkspaceRuntimeSessionService(runtime);
            let location: 'active' | 'archived' | undefined;
            let archived = archivedParam;
            if (archived === undefined) {
              const resolvedLocation =
                await service.getSessionLocation(sessionId);
              if (resolvedLocation === 'conflict') {
                throw new SessionConflictError(sessionId);
              }
              location = resolvedLocation;
              if (location === 'archived') {
                archived = true;
              } else if (location === 'active') {
                archived = false;
              }
            } else {
              const resolvedLocation =
                await service.getSessionLocation(sessionId);
              if (resolvedLocation === 'conflict') {
                throw new SessionConflictError(sessionId);
              }
              if (archived === false) {
                location = resolvedLocation;
              }
            }
            if (archived !== undefined) {
              const persisted = await service.getSessionTitleHistory(
                sessionId,
                {
                  archived,
                  signal: controller.signal,
                },
              );
              if (persisted) return persisted;
            }
            const canUseLiveFallback =
              archivedParam !== true &&
              (location === undefined || location === 'active');
            if (canUseLiveFallback) {
              try {
                const live = runtime.bridge.getSessionSummary(sessionId);
                if (live?.displayName) {
                  return {
                    current: {
                      displayName: live.displayName,
                      source: live.titleSource ?? 'prompt',
                      updatedAt: live.updatedAt ?? new Date().toISOString(),
                    },
                    history: [],
                  };
                }
              } catch (err) {
                if (!(err instanceof SessionNotFoundError)) {
                  throw err;
                }
              }
            }
            throw new SessionNotFoundError(sessionId);
          });
        },
      );
      assertCurrent?.();
      if (controller.signal.aborted || res.writableEnded) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        sessionId,
        current: result.current ?? null,
        history: result.history,
      });
    } catch (err) {
      if (controller.signal.aborted || res.writableEnded) return;
      if (isGenerationClosedError(err)) {
        sendGenerationClosedError(res, err);
        return;
      }
      sendBridgeError(res, err, { route, sessionId });
    } finally {
      res.off('close', onClose);
    }
  }

  app.get('/session/:id/title/history', async (req: Request, res: Response) => {
    const route = 'GET /session/:id/title/history';
    const sessionId = resolveSessionIdParam(req, res);
    if (!sessionId) return;
    const runtime = requireSessionRuntime({
      sessionId,
      route,
      res,
      workspaceRegistry,
      daemonLog,
      allowPersistedPrimaryFallback: true,
    });
    if (!runtime) return;
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    await handleHistory(req, res, runtime, sessionId, route);
  });

  app.get(
    '/workspaces/:workspace/session/:id/title/history',
    async (req: Request, res: Response) => {
      const route = 'GET /workspaces/:workspace/session/:id/title/history';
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
        sendAmbiguousSessionOwnerResponse(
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
        sendSessionWorkspaceConflictResponse(
          res,
          route,
          sessionId,
          runtime,
          liveOwner.runtime,
          daemonLog,
        );
        return;
      }
      await handleHistory(req, res, runtime, sessionId, route);
    },
  );
}
