/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  fetchGitHubPullRequestRetargetInfo,
  isValidGitHubBaseBranchName,
  retargetGitHubPullRequestBase,
} from '@qwen-code/qwen-code-core/utils/github-pr-retarget.js';
import { isValidSessionId } from '../support/config/session-id.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { requireSessionId, safeBody } from '../server/request-helpers.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';
import type { WorkspacePrCacheLocals } from './workspace-github-pr-bundle.js';
import {
  createRequestAbortScope,
  mapActionFailureToHttp,
  parsePrNumberParam,
  refreshBoundPrBestEffort,
  resolveBoundGitHubPrForAction,
  sendActionError,
  SESSION_PR_REFRESH_BOOT_WAIT_MS,
} from './session-pr-actions-route.js';

const RETARGET_ALLOWED_KEYS = new Set(['baseBranch', 'expectedBaseRefName']);

export interface SessionPrRetargetRouteDeps {
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  requireTrustedRuntimeForWorkspaceRoute: (
    req: Request,
    res: Response,
    route: string,
  ) => WorkspaceRuntime | null;
  sendBridgeError: SendBridgeError;
  getRetargetInfo?: typeof fetchGitHubPullRequestRetargetInfo;
  retargetPr?: typeof retargetGitHubPullRequestBase;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  refreshBootWaitMs?: number;
}

function validateSessionAndPr(
  req: Request,
  res: Response,
): { sessionId: string; prNumber: number } | null {
  const sessionId = requireSessionId(req, res);
  if (sessionId === null) return null;
  if (!isValidSessionId(sessionId)) {
    res.status(400).json({
      error: '`sessionId` must be a valid session id',
      code: 'invalid_session_id',
    });
    return null;
  }
  const prNumber = parsePrNumberParam(req, res);
  if (prNumber === null) return null;
  return { sessionId, prNumber };
}

function parseRetargetBody(
  req: Request,
  res: Response,
): { baseBranch: string; expectedBaseRefName: string } | null {
  if (
    req.body !== undefined &&
    (typeof req.body !== 'object' ||
      req.body === null ||
      Array.isArray(req.body))
  ) {
    res.status(400).json({
      error: 'Request body must be a JSON object',
      code: 'invalid_pr_action',
    });
    return null;
  }
  const body = safeBody(req);
  const unknownKeys = Object.keys(body).filter(
    (key) => !RETARGET_ALLOWED_KEYS.has(key),
  );
  if (unknownKeys.length > 0) {
    res.status(400).json({
      error: `Unknown fields in request body: ${unknownKeys.join(', ')}`,
      code: 'invalid_pr_action',
    });
    return null;
  }
  const rawBase = body['baseBranch'];
  if (
    typeof rawBase !== 'string' ||
    !isValidGitHubBaseBranchName(rawBase.trim())
  ) {
    res.status(400).json({
      error: '`baseBranch` must be a valid git branch name',
      code: 'invalid_pr_action',
    });
    return null;
  }
  const rawExpected = body['expectedBaseRefName'];
  if (
    typeof rawExpected !== 'string' ||
    !isValidGitHubBaseBranchName(rawExpected.trim())
  ) {
    res.status(400).json({
      error: '`expectedBaseRefName` must be a valid git branch name',
      code: 'invalid_pr_action',
    });
    return null;
  }
  const baseBranch = rawBase.trim();
  const expectedBaseRefName = rawExpected.trim();
  if (baseBranch === expectedBaseRefName) {
    res.status(400).json({
      error: '`baseBranch` must differ from `expectedBaseRefName`',
      code: 'invalid_pr_action',
    });
    return null;
  }
  return { baseBranch, expectedBaseRefName };
}

export function registerSessionPrRetargetRoutes(
  app: Application,
  deps: SessionPrRetargetRouteDeps,
): void {
  const getRetargetInfo =
    deps.getRetargetInfo ?? fetchGitHubPullRequestRetargetInfo;
  const retargetPr = deps.retargetPr ?? retargetGitHubPullRequestBase;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;
  const refreshBootWaitMs =
    deps.refreshBootWaitMs ?? SESSION_PR_REFRESH_BOOT_WAIT_MS;

  app.get(
    '/workspaces/:workspace/session/:id/prs/:number/retarget-info',
    async (req, res) => {
      const route =
        'GET /workspaces/:workspace/session/:id/prs/:number/retarget-info';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
      if (!runtime) return;
      applyReadHeaders(res);
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const ids = validateSessionAndPr(req, res);
      if (!ids) return;
      const abortScope = createRequestAbortScope(res);
      try {
        const resolved = await resolveBoundGitHubPrForAction(
          runtime,
          ids.sessionId,
          ids.prNumber,
          { isAllowedHost },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome = await getRetargetInfo(
          resolved.binding.url,
          runtime.workspaceCwd,
          {
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (outcome.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              {
                ...(outcome.binary !== undefined
                  ? { binary: outcome.binary }
                  : {}),
                isMutation: false,
              },
            ),
          );
          return;
        }
        const { kind: _kind, ...info } = outcome;
        res.status(200).json(info);
      } catch (err) {
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      } finally {
        abortScope.dispose();
      }
    },
  );

  app.post(
    '/workspaces/:workspace/session/:id/prs/:number/retarget',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/session/:id/prs/:number/retarget';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const ids = validateSessionAndPr(req, res);
      if (!ids) return;
      const parsedBody = parseRetargetBody(req, res);
      if (!parsedBody) return;
      const abortScope = createRequestAbortScope(res);
      try {
        const resolved = await resolveBoundGitHubPrForAction(
          runtime,
          ids.sessionId,
          ids.prNumber,
          { isAllowedHost },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome = await retargetPr(
          resolved.binding.url,
          runtime.workspaceCwd,
          {
            baseBranch: parsedBody.baseBranch,
            expectedBaseRefName: parsedBody.expectedBaseRefName,
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          },
        );
        if (outcome.kind === 'ok') {
          (req.app.locals as WorkspacePrCacheLocals).invalidateWorkspacePr?.(
            runtime.workspaceCwd,
            ids.prNumber,
          );
        }
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (outcome.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              {
                ...(outcome.binary !== undefined
                  ? { binary: outcome.binary }
                  : {}),
                isMutation: true,
              },
            ),
          );
          return;
        }
        const refreshedPr = await refreshBoundPrBestEffort(
          req,
          runtime,
          ids.sessionId,
          ids.prNumber,
          refreshBootWaitMs,
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        res.status(200).json({
          retargeted: true,
          previousBaseRefName: outcome.previousBaseRefName,
          baseRefName: outcome.baseRefName,
          ...(outcome.headRefName !== undefined
            ? { headRefName: outcome.headRefName }
            : {}),
          ...(refreshedPr !== undefined ? { pr: refreshedPr } : {}),
        });
      } catch (err) {
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      } finally {
        abortScope.dispose();
      }
    },
  );
}
