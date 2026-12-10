/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { isValidSessionId } from '@qwen-code/serve/support/config/session-id.js';
import type { SendBridgeError } from '../server/error-response.js';
import { requireSessionId, safeBody } from '../server/request-helpers.js';
import type { RefreshBoundSessionPrResult } from '../server/session-pr-refresh.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

export function registerSessionPrRefreshRoute(
  app: Application,
  {
    mutate,
    requireTrustedRuntimeForWorkspaceRoute,
    sendBridgeError,
  }: {
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    requireTrustedRuntimeForWorkspaceRoute: (
      req: Request,
      res: Response,
      route: string,
    ) => WorkspaceRuntime | null;
    sendBridgeError: SendBridgeError;
  },
): void {
  app.post(
    '/workspaces/:workspace/session/:id/prs/:number/refresh',
    mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/session/:id/prs/:number/refresh';
      const runtime = requireTrustedRuntimeForWorkspaceRoute(req, res, route);
      if (!runtime) return;
      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      if (!isValidSessionId(sessionId)) {
        res.status(400).json({
          error: '`sessionId` must be a valid session id',
          code: 'invalid_session_id',
        });
        return;
      }
      const rawNumber = req.params['number'] ?? '';
      const prNumber = Number(rawNumber);
      if (!/^[1-9]\d*$/.test(rawNumber) || !Number.isSafeInteger(prNumber)) {
        res.status(400).json({
          error: '`number` must be a positive pull request number',
          code: 'invalid_pr_number',
        });
        return;
      }
      if (Object.keys(safeBody(req)).length > 0) {
        res.status(400).json({
          error: 'PR refresh accepts no request body or target override',
          code: 'invalid_pr_refresh',
        });
        return;
      }
      const locals = req.app.locals as {
        sessionPrRefreshBootReady?: boolean;
        sessionPrRefreshBootPromise?: Promise<unknown>;
        sessionPrRefreshBound?: (
          selected: WorkspaceRuntime,
          id: string,
          number: number,
        ) => Promise<RefreshBoundSessionPrResult>;
      };
      if (locals.sessionPrRefreshBootReady === false) {
        await (locals.sessionPrRefreshBootPromise ?? Promise.resolve());
      }
      const refresh = locals.sessionPrRefreshBound;
      if (!refresh) {
        res.status(503).json({
          error:
            'On-demand PR refresh is unavailable in this daemon configuration.',
          code: 'pr_refresh_disabled',
          retryable: true,
        });
        return;
      }
      try {
        const result = await refresh(runtime, sessionId, prNumber);
        if (result.kind === 'error') {
          res.status(result.status).json({
            error: result.message,
            code: result.code,
            retryable: result.retryable,
          });
          return;
        }
        res.status(200).json({ pr: result.pr });
      } catch (error) {
        sendBridgeError(res, error, {
          route,
          sessionId,
          fallback: 'Could not refresh the session pull request',
        });
      }
    },
  );
}
