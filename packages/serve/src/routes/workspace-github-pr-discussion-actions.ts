/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { parseGitHubPullRequestTarget } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import {
  replyToGitHubPullRequestReviewThread,
  setGitHubPullRequestReaction,
  setGitHubPullRequestReviewThreadResolution,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion-actions.js';
import {
  isValidGitHubGraphqlNodeId,
  isValidGitHubPrReactionContent,
  validateGitHubPullRequestCommentBody,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion.js';
import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import {
  canonicalGhRepoArg,
  isSafeGhRepoArg,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveSessionManagedGitCwdForRoute,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  createRequestAbortScope,
  mapActionFailureToHttp,
  parsePrNumberParam,
  sendActionError,
} from './session-pr-actions-route.js';
import {
  repoSelectorHostProblem,
  type WorkspacePrDiscussionCache,
} from './workspace-github-pr-discussion.js';

export const WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY =
  'workspace_github_pr_discussion_actions' as const;

const REPLY_ALLOWED_KEYS = new Set(['body', 'repo', 'cwd', 'sessionId']);
const RESOLUTION_ALLOWED_KEYS = new Set([
  'resolved',
  'repo',
  'cwd',
  'sessionId',
]);
const REACTION_ALLOWED_KEYS = new Set([
  'subjectId',
  'content',
  'action',
  'repo',
  'cwd',
  'sessionId',
]);

export interface WorkspaceGitHubPrDiscussionActionsRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  cache?: WorkspacePrDiscussionCache;
  resolvePullRequestUrl?: typeof resolveWorkspacePullRequestUrl;
  replyToReviewThread?: typeof replyToGitHubPullRequestReviewThread;
  setReviewThreadResolution?: typeof setGitHubPullRequestReviewThreadResolution;
  setReaction?: typeof setGitHubPullRequestReaction;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  onPrMutated?: (workspaceCwd: string, prNumber: number) => void;
}

function resolveTrustedRuntimeOrRespond(
  deps: Pick<
    WorkspaceGitHubPrDiscussionActionsRouteDeps,
    'workspaceRegistry' | 'sendBridgeError'
  >,
  req: Request,
  res: Response,
  route: string,
): WorkspaceRuntime | null {
  const resolved = resolveWorkspaceRuntimeFromParam(
    deps.workspaceRegistry,
    req,
    res,
  );
  if (!resolved) return null;
  if (!requireTrustedWorkspaceRuntime(resolved, res)) return null;
  try {
    resolved.generationGuard?.assertOpen();
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return null;
    deps.sendBridgeError(res, err, { route });
    return null;
  }
  if (res.writableEnded || res.destroyed) return null;
  return resolved;
}

function assertRuntimeOpenOrRespond(
  deps: Pick<WorkspaceGitHubPrDiscussionActionsRouteDeps, 'sendBridgeError'>,
  runtime: WorkspaceRuntime,
  res: Response,
  route: string,
): boolean {
  try {
    runtime.generationGuard?.assertOpen();
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return false;
    deps.sendBridgeError(res, err, { route });
    return false;
  }
  return true;
}

function parseOptionalSelectorString(
  bodyValue: unknown,
  queryValue: unknown,
): { kind: 'ok'; value?: string } | { kind: 'invalid' } | { kind: 'conflict' } {
  if (bodyValue !== undefined) {
    if (typeof bodyValue !== 'string' || bodyValue.length === 0) {
      return { kind: 'invalid' };
    }
    if (queryValue !== undefined && queryValue !== bodyValue) {
      return { kind: 'conflict' };
    }
    return { kind: 'ok', value: bodyValue };
  }
  if (queryValue === undefined) return { kind: 'ok' };
  if (typeof queryValue !== 'string' || queryValue.length === 0) {
    return { kind: 'invalid' };
  }
  return { kind: 'ok', value: queryValue };
}

function parseThreadIdParam(req: Request, res: Response): string | null {
  const raw = req.params['threadId'];
  if (!isValidGitHubGraphqlNodeId(raw)) {
    res.status(400).json({
      error: 'Review thread ID must be a valid GitHub node ID',
      code: 'invalid_pr_action',
    });
    return null;
  }
  return raw;
}

function parseStrictJsonObject(
  req: Request,
  res: Response,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> | null {
  if (
    typeof req.body !== 'object' ||
    req.body === null ||
    Array.isArray(req.body)
  ) {
    res.status(400).json({
      error: 'Request body must be a JSON object',
      code: 'invalid_pr_action',
    });
    return null;
  }
  const rawBody = req.body as Record<string, unknown>;
  const unknownKeys = Object.keys(rawBody).filter(
    (key) => !allowedKeys.has(key),
  );
  if (unknownKeys.length > 0) {
    res.status(400).json({
      error: `Unknown fields in request body: ${unknownKeys.join(', ')}`,
      code: 'invalid_pr_action',
    });
    return null;
  }
  return rawBody;
}

interface ResolvedPrMutationTarget {
  runtime: WorkspaceRuntime;
  prNumber: number;
  cwd: string;
  env: Readonly<Record<string, string | undefined>> | undefined;
  prUrl: string;
}

async function resolveMutationTarget(
  deps: WorkspaceGitHubPrDiscussionActionsRouteDeps,
  req: Request,
  res: Response,
  route: string,
  runtime: WorkspaceRuntime,
  prNumber: number,
  rawBody: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ResolvedPrMutationTarget | null> {
  const resolvePullRequestUrl =
    deps.resolvePullRequestUrl ?? resolveWorkspacePullRequestUrl;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;

  const repoParsed = parseOptionalSelectorString(
    rawBody['repo'],
    req.query['repo'],
  );
  if (repoParsed.kind !== 'ok') {
    res.status(400).json({
      error:
        repoParsed.kind === 'conflict'
          ? '`repo` in body conflicts with query parameter'
          : 'repo must be a non-empty [host/]owner/repo slug',
      code: 'invalid_pr_reference',
    });
    return null;
  }
  const repoSlug = repoParsed.value;
  if (repoSlug !== undefined && !isSafeGhRepoArg(repoSlug)) {
    res.status(400).json({
      error: 'repo must be a valid [host/]owner/repo slug',
      code: 'invalid_pr_reference',
    });
    return null;
  }

  const cwdParsed = parseOptionalSelectorString(
    rawBody['cwd'],
    req.query['cwd'],
  );
  if (cwdParsed.kind !== 'ok') {
    res.status(400).json({
      error: 'invalid_cwd',
      message:
        cwdParsed.kind === 'conflict'
          ? '`cwd` in body conflicts with query parameter'
          : 'The supplied cwd is invalid or outside the workspace',
    });
    return null;
  }

  const sessionParsed = parseOptionalSelectorString(
    rawBody['sessionId'],
    req.query['sessionId'],
  );
  if (sessionParsed.kind !== 'ok') {
    res.status(400).json({
      error:
        sessionParsed.kind === 'conflict'
          ? '`sessionId` in body conflicts with query parameter'
          : '`sessionId` must be a non-empty string',
      code: 'invalid_pr_action',
    });
    return null;
  }

  const reqForCwd =
    rawBody['cwd'] !== undefined || rawBody['sessionId'] !== undefined
      ? (Object.create(req, {
          query: {
            value: {
              ...req.query,
              ...(cwdParsed.value !== undefined
                ? { cwd: cwdParsed.value }
                : {}),
              ...(sessionParsed.value !== undefined
                ? { sessionId: sessionParsed.value }
                : {}),
            },
            enumerable: true,
            configurable: true,
          },
        }) as Request)
      : req;

  const cwd = await resolveSessionManagedGitCwdForRoute(
    reqForCwd,
    res,
    runtime,
    route,
    deps.sendBridgeError,
    { materialize: false },
  );
  if (cwd === undefined) return null;
  if (signal.aborted || res.writableEnded || res.destroyed) return null;

  const env = runtime.env.effectiveEnv;
  const hostProblem = await repoSelectorHostProblem(
    repoSlug,
    cwd,
    env,
    isAllowedHost,
  );
  if (signal.aborted || res.writableEnded || res.destroyed) return null;
  if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return null;
  if (hostProblem !== undefined) {
    res.status(400).json({
      error: hostProblem,
      code: 'invalid_pr_reference',
    });
    return null;
  }

  const canonicalRepo =
    repoSlug === undefined
      ? undefined
      : (canonicalGhRepoArg(repoSlug) ?? repoSlug);
  const resolved = await resolvePullRequestUrl(cwd, prNumber, {
    ...(canonicalRepo !== undefined ? { repo: canonicalRepo } : {}),
    env,
    signal,
  });
  if (signal.aborted || res.writableEnded || res.destroyed) return null;
  if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return null;
  if (resolved.kind === 'error') {
    sendActionError(
      res,
      mapActionFailureToHttp(
        resolved.reason,
        resolved.message,
        runtime.workspaceCwd,
        {
          ...(resolved.binary !== undefined ? { binary: resolved.binary } : {}),
          isMutation: false,
        },
      ),
    );
    return null;
  }

  const target = parseGitHubPullRequestTarget(resolved.url);
  if (!target || target.number !== prNumber) {
    sendActionError(
      res,
      mapActionFailureToHttp(
        'failed',
        'GitHub returned an invalid pull request URL.',
        runtime.workspaceCwd,
        { isMutation: false },
      ),
    );
    return null;
  }

  const allowed = await isAllowedHost(target.host, cwd, env);
  if (signal.aborted || res.writableEnded || res.destroyed) return null;
  if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return null;
  if (!allowed) {
    res.status(400).json({
      error: 'pull request host is not configured for this workspace',
      code: 'invalid_pr_reference',
    });
    return null;
  }

  return {
    runtime,
    prNumber,
    cwd,
    env,
    prUrl: resolved.url,
  };
}

export function registerWorkspaceGitHubPrDiscussionActionsRoutes(
  app: Application,
  deps: WorkspaceGitHubPrDiscussionActionsRouteDeps,
): void {
  const replyToReviewThread =
    deps.replyToReviewThread ?? replyToGitHubPullRequestReviewThread;
  const setReviewThreadResolution =
    deps.setReviewThreadResolution ??
    setGitHubPullRequestReviewThreadResolution;
  const setReaction = deps.setReaction ?? setGitHubPullRequestReaction;

  app.post(
    '/workspaces/:workspace/github/prs/:number/review-threads/:threadId/replies',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/replies';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const threadId = parseThreadIdParam(req, res);
      if (threadId === null) return;
      const rawBody = parseStrictJsonObject(req, res, REPLY_ALLOWED_KEYS);
      if (!rawBody) return;

      const bodyCheck = validateGitHubPullRequestCommentBody(rawBody['body']);
      if (bodyCheck.kind === 'error') {
        res.status(400).json({
          error: bodyCheck.message,
          code: 'invalid_pr_action',
        });
        return;
      }

      const abortScope = createRequestAbortScope(res);
      try {
        const ctx = await resolveMutationTarget(
          deps,
          req,
          res,
          route,
          runtime,
          prNumber,
          rawBody,
          abortScope.signal,
        );
        if (!ctx) return;

        const outcome = await replyToReviewThread(ctx.prUrl, ctx.cwd, {
          threadId,
          body: bodyCheck.body,
          env: ctx.env,
          signal: abortScope.signal,
          assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
        });
        if (outcome.kind === 'ok') {
          deps.cache?.invalidate(runtime.workspaceCwd, prNumber);
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
        }
        if (res.writableEnded || res.destroyed) return;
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

        res.status(201).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          prNumber,
          threadId: outcome.threadId,
          comment: outcome.comment,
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

  app.post(
    '/workspaces/:workspace/github/prs/:number/review-threads/:threadId/resolution',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/resolution';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const threadId = parseThreadIdParam(req, res);
      if (threadId === null) return;
      const rawBody = parseStrictJsonObject(req, res, RESOLUTION_ALLOWED_KEYS);
      if (!rawBody) return;

      if (typeof rawBody['resolved'] !== 'boolean') {
        res.status(400).json({
          error: '`resolved` must be a boolean',
          code: 'invalid_pr_action',
        });
        return;
      }
      const resolvedFlag = rawBody['resolved'];

      const abortScope = createRequestAbortScope(res);
      try {
        const ctx = await resolveMutationTarget(
          deps,
          req,
          res,
          route,
          runtime,
          prNumber,
          rawBody,
          abortScope.signal,
        );
        if (!ctx) return;

        const outcome = await setReviewThreadResolution(ctx.prUrl, ctx.cwd, {
          threadId,
          resolved: resolvedFlag,
          env: ctx.env,
          signal: abortScope.signal,
          assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
        });
        if (outcome.kind === 'ok') {
          deps.cache?.invalidate(runtime.workspaceCwd, prNumber);
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
        }
        if (res.writableEnded || res.destroyed) return;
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

        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          prNumber,
          thread: outcome.thread,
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

  app.post(
    '/workspaces/:workspace/github/prs/:number/reactions',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/reactions';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const rawBody = parseStrictJsonObject(req, res, REACTION_ALLOWED_KEYS);
      if (!rawBody) return;

      const subjectId = rawBody['subjectId'];
      if (!isValidGitHubGraphqlNodeId(subjectId)) {
        res.status(400).json({
          error: 'Reaction subject ID must be a valid GitHub node ID',
          code: 'invalid_pr_action',
        });
        return;
      }
      const content = rawBody['content'];
      if (!isValidGitHubPrReactionContent(content)) {
        res.status(400).json({
          error: 'Unsupported reaction content',
          code: 'invalid_pr_action',
        });
        return;
      }
      const action = rawBody['action'];
      if (action !== 'add' && action !== 'remove') {
        res.status(400).json({
          error: 'Reaction action must be "add" or "remove"',
          code: 'invalid_pr_action',
        });
        return;
      }

      const abortScope = createRequestAbortScope(res);
      try {
        const ctx = await resolveMutationTarget(
          deps,
          req,
          res,
          route,
          runtime,
          prNumber,
          rawBody,
          abortScope.signal,
        );
        if (!ctx) return;

        const outcome = await setReaction(ctx.prUrl, ctx.cwd, {
          subjectId,
          content,
          action,
          env: ctx.env,
          signal: abortScope.signal,
          assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
        });
        if (outcome.kind === 'ok') {
          deps.cache?.invalidate(runtime.workspaceCwd, prNumber);
        }
        if (res.writableEnded || res.destroyed) return;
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

        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          prNumber,
          subjectId: outcome.subjectId,
          content: outcome.content,
          viewerHasReacted: outcome.viewerHasReacted,
          reactionGroups: outcome.reactionGroups,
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
