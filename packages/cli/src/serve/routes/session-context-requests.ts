/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type { ServeContextRequestsCaptureAction } from '@qwen-code/acp-bridge/status';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
} from '@qwen-code/serve/support/config/session-id.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { captureRuntimeGenerationAssertion } from './runtime-generation-assertion.js';
import { requireSessionRuntime } from './session-runtime.js';

export interface SessionContextRequestRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
}

const VALID_ACTIONS = new Set<ServeContextRequestsCaptureAction>([
  'enable',
  'disable',
  'clear',
]);

function resolveSessionIdParam(req: Request, res: Response): string | null {
  const raw = req.params['id'] ?? '';
  const sessionId = normalizeSessionIdForLookup(raw);
  if (!sessionId || !isValidSessionId(sessionId)) {
    res.status(400).json({
      error: '`sessionId` must be a valid session id',
      code: 'invalid_session_id',
    });
    return null;
  }
  return sessionId;
}

function parseCaptureAction(
  body: unknown,
): ServeContextRequestsCaptureAction | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const action = (body as { action?: unknown }).action;
  if (
    typeof action === 'string' &&
    VALID_ACTIONS.has(action as ServeContextRequestsCaptureAction)
  ) {
    return action as ServeContextRequestsCaptureAction;
  }
  return null;
}

/**
 * Registers live-session-owner routes for the P2 Context Request Inspector:
 * - `GET /session/:id/context-requests` (`live-session-owner`)
 * - `POST /session/:id/context-requests/capture` (`live-session-owner`, strict mutate)
 *
 * Strictly scoped to the owning live session and trusted workspace; never falls
 * back to the primary workspace runtime.
 */
export function registerSessionContextRequestRoutes(
  app: Application,
  deps: SessionContextRequestRouteDeps,
): void {
  const {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
  } = deps;

  const runLiveOwnerHandler = async (
    req: Request,
    res: Response,
    route: string,
    exec: (
      sessionId: string,
      runtime: NonNullable<ReturnType<typeof requireSessionRuntime>>,
    ) => Promise<unknown>,
  ): Promise<void> => {
    const sessionId = resolveSessionIdParam(req, res);
    if (!sessionId) return;

    const runtime = requireSessionRuntime({
      sessionId,
      route,
      res,
      workspaceRegistry,
      daemonLog,
      allowPersistedPrimaryFallback: false,
    });
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);

    const assertCurrent = captureRuntimeGenerationAssertion(
      workspaceRegistry,
      runtime,
    );
    try {
      await archiveCoordinator.runSharedMany([sessionId], async () => {
        assertCurrent?.();
        const result = await exec(sessionId, runtime);
        assertCurrent?.();
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(result);
      });
    } catch (err) {
      if (res.headersSent) return;
      if (isGenerationClosedError(err)) {
        sendGenerationClosedError(res, err);
        return;
      }
      sendBridgeError(res, err, { route, sessionId });
    }
  };

  app.get('/session/:id/context-requests', async (req, res) => {
    await runLiveOwnerHandler(
      req,
      res,
      'GET /session/:id/context-requests',
      (sessionId, runtime) =>
        runtime.bridge.getSessionContextRequestsStatus(sessionId),
    );
  });

  app.post(
    '/session/:id/context-requests/capture',
    mutate({ strict: true }),
    async (req, res) => {
      const action = parseCaptureAction(req.body);
      if (!action) {
        res.status(400).json({
          error: '`action` must be one of enable, disable, or clear',
          code: 'invalid_request',
        });
        return;
      }
      await runLiveOwnerHandler(
        req,
        res,
        'POST /session/:id/context-requests/capture',
        (sessionId, runtime) =>
          runtime.bridge.setSessionContextRequestsCapture(sessionId, action),
      );
    },
  );
}
