/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  disableGitHubPullRequestAutoMerge,
  enableGitHubPullRequestAutoMerge,
  fetchGitHubPullRequestMergeInfo,
  GITHUB_PR_MERGE_MESSAGE_MAX,
  GITHUB_PR_MERGE_TITLE_MAX,
  isValidGitHubFullHeadSha,
  isValidGitHubMergeMethod,
  mergeGitHubPullRequest,
  normalizeMergeCommitMessage,
  normalizeMergeCommitTitle,
  type GitHubPullRequestMergeMethod,
} from '@qwen-code/qwen-code-core/utils/github-pr-merge.js';
import { isValidSessionId } from '@qwen-code/serve/support/config/session-id.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { requireSessionId, safeBody } from '../server/request-helpers.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';
import {
  createRequestAbortScope,
  mapActionFailureToHttp,
  parsePrNumberParam,
  refreshBoundPrBestEffort,
  resolveBoundGitHubPrForAction,
  sendActionError,
  SESSION_PR_REFRESH_BOOT_WAIT_MS,
} from './session-pr-actions-route.js';

export interface SessionPrMergeRouteDeps {
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  requireTrustedRuntimeForWorkspaceRoute: (
    req: Request,
    res: Response,
    route: string,
  ) => WorkspaceRuntime | null;
  sendBridgeError: SendBridgeError;
  getMergeInfo?: typeof fetchGitHubPullRequestMergeInfo;
  mergePr?: typeof mergeGitHubPullRequest;
  enableAutoMerge?: typeof enableGitHubPullRequestAutoMerge;
  disableAutoMerge?: typeof disableGitHubPullRequestAutoMerge;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  refreshBootWaitMs?: number;
}

const MERGE_ALLOWED_KEYS = new Set([
  'method',
  'expectedHeadSha',
  'commitTitle',
  'commitMessage',
]);

interface ValidatedMergeRequestBody {
  method: GitHubPullRequestMergeMethod;
  expectedHeadSha: string;
  commitTitle?: string;
  commitMessage?: string;
}

function parseMergeOrAutoMergeBody(
  req: Request,
  res: Response,
): ValidatedMergeRequestBody | null {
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
  const rawBody = safeBody(req);
  const unknownKeys = Object.keys(rawBody).filter(
    (key) => !MERGE_ALLOWED_KEYS.has(key),
  );
  if (unknownKeys.length > 0) {
    res.status(400).json({
      error: `Unknown fields in request body: ${unknownKeys.join(', ')}`,
      code: 'invalid_pr_action',
    });
    return null;
  }

  const method = rawBody['method'];
  if (!isValidGitHubMergeMethod(method)) {
    res.status(400).json({
      error: '`method` must be one of `merge`, `squash`, or `rebase`',
      code: 'invalid_pr_action',
    });
    return null;
  }

  const rawHeadSha = rawBody['expectedHeadSha'];
  if (
    typeof rawHeadSha !== 'string' ||
    !isValidGitHubFullHeadSha(rawHeadSha.trim())
  ) {
    res.status(400).json({
      error:
        '`expectedHeadSha` must be a full 40- or 64-character git commit SHA',
      code: 'invalid_pr_action',
    });
    return null;
  }
  const expectedHeadSha = rawHeadSha.trim();

  const rawTitle = rawBody['commitTitle'];
  let commitTitle: string | undefined;
  if (rawTitle !== undefined) {
    if (typeof rawTitle !== 'string') {
      res.status(400).json({
        error: '`commitTitle` must be a string',
        code: 'invalid_pr_action',
      });
      return null;
    }
    if (rawTitle.trim().length > 0) {
      if (method === 'rebase') {
        res.status(400).json({
          error: 'Custom `commitTitle` is not supported for rebase merges',
          code: 'invalid_pr_action',
        });
        return null;
      }
      const normalized = normalizeMergeCommitTitle(rawTitle);
      if (!normalized) {
        res.status(400).json({
          error: `\`commitTitle\` must be 1..${GITHUB_PR_MERGE_TITLE_MAX} characters without control characters or line breaks`,
          code: 'invalid_pr_action',
        });
        return null;
      }
      commitTitle = normalized;
    }
  }

  const rawMessage = rawBody['commitMessage'];
  let commitMessage: string | undefined;
  if (rawMessage !== undefined) {
    if (typeof rawMessage !== 'string') {
      res.status(400).json({
        error: '`commitMessage` must be a string',
        code: 'invalid_pr_action',
      });
      return null;
    }
    if (method === 'rebase') {
      if (rawMessage.trim().length > 0) {
        res.status(400).json({
          error: 'Custom `commitMessage` is not supported for rebase merges',
          code: 'invalid_pr_action',
        });
        return null;
      }
    } else {
      const normalized = normalizeMergeCommitMessage(rawMessage);
      if (normalized === undefined) {
        res.status(400).json({
          error: `\`commitMessage\` must be at most ${GITHUB_PR_MERGE_MESSAGE_MAX} characters without disallowed control characters`,
          code: 'invalid_pr_action',
        });
        return null;
      }
      commitMessage = normalized;
    }
  }

  return {
    method,
    expectedHeadSha,
    ...(commitTitle !== undefined ? { commitTitle } : {}),
    ...(commitMessage !== undefined ? { commitMessage } : {}),
  };
}

export function registerSessionPrMergeRoutes(
  app: Application,
  deps: SessionPrMergeRouteDeps,
): void {
  const getMergeInfo = deps.getMergeInfo ?? fetchGitHubPullRequestMergeInfo;
  const mergePr = deps.mergePr ?? mergeGitHubPullRequest;
  const enableAutoMerge =
    deps.enableAutoMerge ?? enableGitHubPullRequestAutoMerge;
  const disableAutoMerge =
    deps.disableAutoMerge ?? disableGitHubPullRequestAutoMerge;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;
  const refreshBootWaitMs =
    deps.refreshBootWaitMs ?? SESSION_PR_REFRESH_BOOT_WAIT_MS;

  app.get(
    '/workspaces/:workspace/session/:id/prs/:number/merge-info',
    async (req, res) => {
      const route =
        'GET /workspaces/:workspace/session/:id/prs/:number/merge-info';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
      if (!runtime) return;
      applyReadHeaders(res);

      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      if (!isValidSessionId(sessionId)) {
        res.status(400).json({ error: 'Invalid sessionId' });
        return;
      }
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      const abortScope = createRequestAbortScope(res);
      try {
        const resolved = await resolveBoundGitHubPrForAction(
          runtime,
          sessionId,
          prNumber,
          { isAllowedHost },
        );
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome = await getMergeInfo(
          resolved.binding.url,
          runtime.workspaceCwd,
          {
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          },
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        runtime.generationGuard?.assertOpen();
        if (outcome.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              { binary: outcome.binary, isMutation: false },
            ),
          );
          return;
        }
        const { kind: _kind, ...info } = outcome;
        res.status(200).json(info);
      } catch (err) {
        if (abortScope.signal.aborted || res.writableEnded) return;
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      } finally {
        abortScope.dispose();
      }
    },
  );

  app.post(
    '/workspaces/:workspace/session/:id/prs/:number/merge',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/session/:id/prs/:number/merge';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
      if (!runtime) return;

      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      if (!isValidSessionId(sessionId)) {
        res.status(400).json({ error: 'Invalid sessionId' });
        return;
      }
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseMergeOrAutoMergeBody(req, res);
      if (body === null) return;

      const abortScope = createRequestAbortScope(res);
      try {
        const resolved = await resolveBoundGitHubPrForAction(
          runtime,
          sessionId,
          prNumber,
          { isAllowedHost },
        );
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome = await mergePr(
          resolved.binding.url,
          runtime.workspaceCwd,
          {
            ...body,
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          },
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        runtime.generationGuard?.assertOpen();
        if (outcome.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              { binary: outcome.binary, isMutation: true },
            ),
          );
          return;
        }
        const refreshed = await refreshBoundPrBestEffort(
          req,
          runtime,
          sessionId,
          prNumber,
          refreshBootWaitMs,
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        res.status(200).json({
          merged: true,
          method: outcome.method,
          ...(outcome.sha !== undefined ? { sha: outcome.sha } : {}),
          message: outcome.message,
          ...(refreshed !== undefined ? { pr: refreshed } : {}),
        });
      } catch (err) {
        if (abortScope.signal.aborted || res.writableEnded) return;
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      } finally {
        abortScope.dispose();
      }
    },
  );

  app.post(
    '/workspaces/:workspace/session/:id/prs/:number/auto-merge',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/session/:id/prs/:number/auto-merge';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
      if (!runtime) return;

      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      if (!isValidSessionId(sessionId)) {
        res.status(400).json({ error: 'Invalid sessionId' });
        return;
      }
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseMergeOrAutoMergeBody(req, res);
      if (body === null) return;

      const abortScope = createRequestAbortScope(res);
      try {
        const resolved = await resolveBoundGitHubPrForAction(
          runtime,
          sessionId,
          prNumber,
          { isAllowedHost },
        );
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome = await enableAutoMerge(
          resolved.binding.url,
          runtime.workspaceCwd,
          {
            ...body,
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          },
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        runtime.generationGuard?.assertOpen();
        if (outcome.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              { binary: outcome.binary, isMutation: true },
            ),
          );
          return;
        }
        const refreshed = await refreshBoundPrBestEffort(
          req,
          runtime,
          sessionId,
          prNumber,
          refreshBootWaitMs,
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        res.status(200).json({
          autoMergeEnabled: true,
          method: outcome.method,
          ...(outcome.enabledAt !== undefined
            ? { enabledAt: outcome.enabledAt }
            : {}),
          ...(refreshed !== undefined ? { pr: refreshed } : {}),
        });
      } catch (err) {
        if (abortScope.signal.aborted || res.writableEnded) return;
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      } finally {
        abortScope.dispose();
      }
    },
  );

  app.post(
    '/workspaces/:workspace/session/:id/prs/:number/auto-merge/disable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/session/:id/prs/:number/auto-merge/disable';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
      if (!runtime) return;

      const sessionId = requireSessionId(req, res);
      if (sessionId === null) return;
      if (!isValidSessionId(sessionId)) {
        res.status(400).json({ error: 'Invalid sessionId' });
        return;
      }
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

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
        return;
      }
      const rawBody = safeBody(req);
      const unknownKeys = Object.keys(rawBody);
      if (unknownKeys.length > 0) {
        res.status(400).json({
          error: `Unknown fields in request body: ${unknownKeys.join(', ')}`,
          code: 'invalid_pr_action',
        });
        return;
      }

      const abortScope = createRequestAbortScope(res);
      try {
        const resolved = await resolveBoundGitHubPrForAction(
          runtime,
          sessionId,
          prNumber,
          { isAllowedHost },
        );
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome = await disableAutoMerge(
          resolved.binding.url,
          runtime.workspaceCwd,
          {
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          },
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        runtime.generationGuard?.assertOpen();
        if (outcome.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              { binary: outcome.binary, isMutation: true },
            ),
          );
          return;
        }
        const refreshed = await refreshBoundPrBestEffort(
          req,
          runtime,
          sessionId,
          prNumber,
          refreshBootWaitMs,
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        res.status(200).json({
          autoMergeDisabled: true,
          ...(refreshed !== undefined ? { pr: refreshed } : {}),
        });
      } catch (err) {
        if (abortScope.signal.aborted || res.writableEnded) return;
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
      } finally {
        abortScope.dispose();
      }
    },
  );
}
