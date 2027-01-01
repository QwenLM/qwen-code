/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  readSessionPrsDetailed,
  type SessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  dismissGitHubPullRequestReview,
  fetchGitHubPullRequestBlockingReviews,
  GITHUB_PR_DISMISS_MESSAGE_MAX,
  isValidGitHubHeadSha,
  isValidGitHubReviewId,
  normalizeDismissReviewMessage,
  parseGitHubPullRequestTarget,
  updateGitHubPullRequestBranch,
  type DismissGitHubPullRequestReviewResult,
  type FetchGitHubPullRequestBlockingReviewsResult,
  type GitHubPrActionFailureReason,
  type GitHubPullRequestTarget,
  type UpdateGitHubPullRequestBranchResult,
} from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import { isValidSessionId } from '../support/config/session-id.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { requireSessionId, safeBody } from '../server/request-helpers.js';
import type { RefreshBoundSessionPrResult } from '../server/session-pr-refresh.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { sanitizeGitHubPrErrorMessage } from './workspace-github-prs.js';

export const SESSION_PR_REFRESH_BOOT_WAIT_MS = 5_000;

export interface SessionPrActionsRouteDeps {
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  requireTrustedRuntimeForWorkspaceRoute: (
    req: Request,
    res: Response,
    route: string,
  ) => WorkspaceRuntime | null;
  sendBridgeError: SendBridgeError;
  updateBranch?: typeof updateGitHubPullRequestBranch;
  listBlockingReviews?: typeof fetchGitHubPullRequestBlockingReviews;
  dismissReview?: typeof dismissGitHubPullRequestReview;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  refreshBootWaitMs?: number;
}

export interface ActionHttpError {
  status: 400 | 403 | 404 | 409 | 422 | 502 | 503;
  code: string;
  message: string;
  retryable: boolean;
}

export function mapActionFailureToHttp(
  reason: GitHubPrActionFailureReason,
  rawMessage: string,
  workspaceCwd: string,
  options: { binary?: string; isMutation: boolean },
): ActionHttpError {
  const message = sanitizeGitHubPrErrorMessage(
    rawMessage,
    workspaceCwd,
    options.binary,
  );
  switch (reason) {
    case 'invalid_url':
    case 'invalid_input':
      return {
        status: 400,
        code: 'invalid_pr_action',
        message,
        retryable: false,
      };
    case 'forbidden':
      return {
        status: 403,
        code: 'pr_action_forbidden',
        message,
        retryable: false,
      };
    case 'not_found':
      return { status: 404, code: 'pr_not_found', message, retryable: false };
    case 'merge_conflict':
      return {
        status: 409,
        code: 'pr_merge_conflict',
        message,
        retryable: false,
      };
    case 'head_mismatch':
      return {
        status: 409,
        code: 'pr_head_mismatch',
        message,
        retryable: false,
      };
    case 'base_mismatch':
      return {
        status: 409,
        code: 'pr_base_mismatch',
        message,
        retryable: false,
      };
    case 'unprocessable':
      return {
        status: 422,
        code: 'pr_action_unprocessable',
        message,
        retryable: false,
      };
    case 'rate_limited':
      return {
        status: 503,
        code: 'github_rate_limited',
        message,
        retryable: true,
      };
    case 'timed_out':
      // A killed mutating `gh` subprocess leaves the remote outcome unknown,
      // so follow the serve mutation contract and never advertise safe retry.
      return {
        status: 503,
        code: 'github_timeout',
        message,
        retryable: !options.isMutation,
      };
    case 'cli_unavailable':
      return {
        status: 502,
        code: 'github_cli_unavailable',
        message,
        retryable: false,
      };
    case 'failed':
    default:
      return {
        status: 502,
        code: 'github_action_failed',
        message,
        retryable: false,
      };
  }
}

export function sendActionError(res: Response, error: ActionHttpError): void {
  res.status(error.status).json({
    error: error.message,
    code: error.code,
    retryable: error.retryable,
  });
}

export function parsePrNumberParam(req: Request, res: Response): number | null {
  const rawNumber = req.params['number'] ?? '';
  const prNumber = Number(rawNumber);
  if (!/^[1-9]\d*$/.test(rawNumber) || !Number.isSafeInteger(prNumber)) {
    res.status(400).json({
      error: '`number` must be a positive pull request number',
      code: 'invalid_pr_number',
    });
    return null;
  }
  return prNumber;
}

export type ResolveBoundPrOutcome =
  | { kind: 'ok'; binding: SessionPr; target: GitHubPullRequestTarget }
  | { kind: 'error'; error: ActionHttpError };

export async function resolveBoundGitHubPrForAction(
  runtime: WorkspaceRuntime,
  sessionId: string,
  prNumber: number,
  options: {
    isAllowedHost: typeof isAllowedPrSelectorHost;
  },
): Promise<ResolveBoundPrOutcome> {
  runtime.generationGuard?.assertOpen();
  const service = createWorkspaceRuntimeSessionService(runtime);
  const location = await service.getSessionLocation(sessionId);
  if (location === 'conflict' || location === undefined) {
    return {
      kind: 'error',
      error: {
        status: 404,
        code: 'session_not_found',
        message: 'The session does not exist in the selected workspace.',
        retryable: false,
      },
    };
  }
  const prPath = service.getPrSessionPathForArchiveState(sessionId, location);
  const sidecar = await readSessionPrsDetailed(prPath);
  if (sidecar.status === 'absent') {
    return {
      kind: 'error',
      error: {
        status: 404,
        code: 'pr_not_bound',
        message: 'The session does not have this pull request binding.',
        retryable: false,
      },
    };
  }
  if (sidecar.status !== 'ok') {
    return {
      kind: 'error',
      error: {
        status: 503,
        code: 'session_pr_sidecar_unavailable',
        message: 'The session PR bindings could not be read.',
        retryable: true,
      },
    };
  }
  const candidates = sidecar.prs.filter((pr) => pr.number === prNumber);
  if (candidates.length !== 1) {
    return {
      kind: 'error',
      error: {
        status: 404,
        code: 'pr_not_bound',
        message: 'Pull request number is not uniquely bound to this session.',
        retryable: false,
      },
    };
  }
  const binding = candidates[0]!;
  const target = parseGitHubPullRequestTarget(binding.url);
  if (!target) {
    return {
      kind: 'error',
      error: {
        status: 400,
        code: 'pr_action_unsupported',
        message: 'Only GitHub pull request bindings support this action.',
        retryable: false,
      },
    };
  }
  if (target.number !== prNumber) {
    return {
      kind: 'error',
      error: {
        status: 404,
        code: 'pr_not_bound',
        message:
          'Pull request binding does not match the requested pull request number.',
        retryable: false,
      },
    };
  }
  const allowed = await options.isAllowedHost(
    target.host,
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
    { allowWorkspaceRemote: false },
  );
  if (!allowed) {
    return {
      kind: 'error',
      error: {
        status: 403,
        code: 'pr_host_not_allowed',
        message:
          'The pull request host is not allowed for daemon GitHub access.',
        retryable: false,
      },
    };
  }
  if (binding.state === 'merged' || binding.state === 'closed') {
    return {
      kind: 'error',
      error: {
        status: 409,
        code: 'pr_terminal',
        message: 'Merged or closed pull requests cannot be modified.',
        retryable: false,
      },
    };
  }
  runtime.generationGuard?.assertOpen();
  return { kind: 'ok', binding, target };
}

async function awaitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function refreshBoundPrBestEffort(
  req: Request,
  runtime: WorkspaceRuntime,
  sessionId: string,
  prNumber: number,
  bootWaitMs: number,
): Promise<Omit<SessionPr, 'createdAt'> | undefined> {
  const locals = req.app.locals as {
    sessionPrRefreshBoot?: Promise<unknown>;
    sessionPrRefreshBound?: (
      selected: WorkspaceRuntime,
      id: string,
      number: number,
    ) => Promise<RefreshBoundSessionPrResult>;
  };
  try {
    if (!locals.sessionPrRefreshBound && locals.sessionPrRefreshBoot) {
      const ready = await awaitWithTimeout(
        locals.sessionPrRefreshBoot,
        bootWaitMs,
      );
      if (!ready) return undefined;
    }
    const refresh = locals.sessionPrRefreshBound;
    if (!refresh) return undefined;
    const result = await refresh(runtime, sessionId, prNumber);
    return result.kind === 'ok' ? result.pr : undefined;
  } catch {
    return undefined;
  }
}

export function createRequestAbortScope(res: Response): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.once('close', onClose);
  return {
    signal: controller.signal,
    dispose: () => {
      res.off('close', onClose);
    },
  };
}

export function registerSessionPrActionsRoutes(
  app: Application,
  deps: SessionPrActionsRouteDeps,
): void {
  const updateBranch = deps.updateBranch ?? updateGitHubPullRequestBranch;
  const listBlockingReviews =
    deps.listBlockingReviews ?? fetchGitHubPullRequestBlockingReviews;
  const dismissReview = deps.dismissReview ?? dismissGitHubPullRequestReview;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;
  const refreshBootWaitMs =
    deps.refreshBootWaitMs ?? SESSION_PR_REFRESH_BOOT_WAIT_MS;

  app.post(
    '/workspaces/:workspace/session/:id/prs/:number/update-branch',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/session/:id/prs/:number/update-branch';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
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
      const body = safeBody(req);
      const keys = Object.keys(body);
      const unknownKey = keys.find((k) => k !== 'expectedHeadSha');
      if (unknownKey !== undefined) {
        res.status(400).json({
          error: `Unexpected field \`${unknownKey}\` in update-branch request`,
          code: 'invalid_pr_action',
        });
        return;
      }
      let expectedHeadSha: string | undefined;
      if (body['expectedHeadSha'] !== undefined) {
        if (
          typeof body['expectedHeadSha'] !== 'string' ||
          !isValidGitHubHeadSha(body['expectedHeadSha'].trim())
        ) {
          res.status(400).json({
            error: '`expectedHeadSha` must be a valid git commit SHA',
            code: 'invalid_pr_action',
          });
          return;
        }
        expectedHeadSha = body['expectedHeadSha'].trim();
      }

      const abortScope = createRequestAbortScope(res);
      try {
        const resolved = await resolveBoundGitHubPrForAction(
          runtime,
          sessionId,
          prNumber,
          { isAllowedHost },
        );
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome: UpdateGitHubPullRequestBranchResult = await updateBranch(
          resolved.binding.url,
          runtime.workspaceCwd,
          {
            ...(expectedHeadSha ? { expectedHeadSha } : {}),
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          },
        );
        if (res.writableEnded || res.destroyed) return;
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
        if (res.writableEnded || res.destroyed) return;
        res.status(200).json({
          updated: true,
          message: outcome.message,
          ...(refreshed ? { pr: refreshed } : {}),
        });
      } catch (error) {
        if (res.writableEnded || res.destroyed) return;
        if (sendGenerationClosedError(res, error)) return;
        deps.sendBridgeError(res, error, {
          route,
          sessionId,
          fallback: 'Could not update the pull request branch',
        });
      } finally {
        abortScope.dispose();
      }
    },
  );

  app.get(
    '/workspaces/:workspace/session/:id/prs/:number/blocking-reviews',
    async (req, res) => {
      const route =
        'GET /workspaces/:workspace/session/:id/prs/:number/blocking-reviews';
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
        res.status(400).json({
          error: '`sessionId` must be a valid session id',
          code: 'invalid_session_id',
        });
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
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome: FetchGitHubPullRequestBlockingReviewsResult =
          await listBlockingReviews(
            resolved.binding.url,
            runtime.workspaceCwd,
            { env: runtime.env.effectiveEnv, signal: abortScope.signal },
          );
        if (res.writableEnded || res.destroyed) return;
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
        res.status(200).json({
          state: outcome.state,
          ...(outcome.headSha ? { headSha: outcome.headSha } : {}),
          ...(outcome.viewerLogin ? { viewerLogin: outcome.viewerLogin } : {}),
          reviews: outcome.reviews,
          ...(outcome.truncated ? { truncated: true } : {}),
        });
      } catch (error) {
        if (res.writableEnded || res.destroyed) return;
        if (sendGenerationClosedError(res, error)) return;
        deps.sendBridgeError(res, error, {
          route,
          sessionId,
          fallback: 'Could not list blocking pull request reviews',
        });
      } finally {
        abortScope.dispose();
      }
    },
  );

  app.post(
    '/workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss';
      const runtime = deps.requireTrustedRuntimeForWorkspaceRoute(
        req,
        res,
        route,
      );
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
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      const rawReviewId = req.params['reviewId'] ?? '';
      if (!isValidGitHubReviewId(rawReviewId)) {
        res.status(400).json({
          error: '`reviewId` must be a positive numeric GitHub review id',
          code: 'invalid_review_id',
        });
        return;
      }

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
      const body = safeBody(req);
      const keys = Object.keys(body);
      const unknownKey = keys.find((k) => k !== 'message');
      if (unknownKey !== undefined) {
        res.status(400).json({
          error: `Unexpected field \`${unknownKey}\` in dismiss-review request`,
          code: 'invalid_pr_action',
        });
        return;
      }
      const normalizedMessage =
        typeof body['message'] === 'string'
          ? normalizeDismissReviewMessage(body['message'])
          : undefined;
      if (!normalizedMessage) {
        res.status(400).json({
          error: `\`message\` must be 1..${GITHUB_PR_DISMISS_MESSAGE_MAX} characters without control characters`,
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
        if (abortScope.signal.aborted || res.writableEnded || res.destroyed) {
          return;
        }
        if (resolved.kind === 'error') {
          sendActionError(res, resolved.error);
          return;
        }
        const outcome: DismissGitHubPullRequestReviewResult =
          await dismissReview(resolved.binding.url, runtime.workspaceCwd, {
            reviewId: rawReviewId,
            message: normalizedMessage,
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
          });
        if (res.writableEnded || res.destroyed) return;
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
        if (res.writableEnded || res.destroyed) return;
        res.status(200).json({
          dismissed: true,
          reviewId: outcome.reviewId,
          ...(refreshed ? { pr: refreshed } : {}),
        });
      } catch (error) {
        if (res.writableEnded || res.destroyed) return;
        if (sendGenerationClosedError(res, error)) return;
        deps.sendBridgeError(res, error, {
          route,
          sessionId,
          fallback: 'Could not dismiss the pull request review',
        });
      } finally {
        abortScope.dispose();
      }
    },
  );
}
