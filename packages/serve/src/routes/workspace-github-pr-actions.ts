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
import {
  dismissGitHubPullRequestReview,
  fetchGitHubPullRequestBlockingReviews,
  GITHUB_PR_DISMISS_MESSAGE_MAX,
  isValidGitHubReviewId,
  normalizeDismissReviewMessage,
  parseGitHubPullRequestTarget,
  updateGitHubPullRequestBranch,
} from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import {
  changeGitHubPullRequestState,
  GITHUB_PR_LABEL_NAME_MAX,
  GITHUB_PR_LABELS_MAX,
  GITHUB_PR_RERUN_MAX,
  isValidGitHubPullRequestReviewEvent,
  isValidGitHubPullRequestStateAction,
  isValidGitHubWorkflowRunId,
  normalizeGitHubPullRequestLabelName,
  rerunGitHubPullRequestFailedChecks,
  resolveWorkspacePullRequestUrl,
  submitGitHubPullRequestReview,
  updateGitHubPullRequestLabels,
  validateGitHubPullRequestReviewBody,
} from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  fetchRemoteWebUrl,
  ghRepoArgHost,
  isSafeGhRepoArg,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { safeBody } from '../server/request-helpers.js';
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
import { applyReadHeaders } from './workspace-file-read.js';
import { sanitizeGitHubPrErrorMessage } from './workspace-github-prs.js';

export const WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY =
  'workspace_github_pr_actions' as const;

export interface WorkspaceGitHubPrActionsRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  submitReview?: typeof submitGitHubPullRequestReview;
  changeState?: typeof changeGitHubPullRequestState;
  updateLabels?: typeof updateGitHubPullRequestLabels;
  rerunFailedChecks?: typeof rerunGitHubPullRequestFailedChecks;
  resolvePullRequestUrl?: typeof resolveWorkspacePullRequestUrl;
  getMergeInfo?: typeof fetchGitHubPullRequestMergeInfo;
  mergePr?: typeof mergeGitHubPullRequest;
  enableAutoMerge?: typeof enableGitHubPullRequestAutoMerge;
  disableAutoMerge?: typeof disableGitHubPullRequestAutoMerge;
  updateBranch?: typeof updateGitHubPullRequestBranch;
  listBlockingReviews?: typeof fetchGitHubPullRequestBlockingReviews;
  dismissReview?: typeof dismissGitHubPullRequestReview;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  onPrMutated?: (workspaceCwd: string, prNumber: number) => void;
}

const REPO_SELECTOR_KEY = 'repo';

const REVIEW_ALLOWED_KEYS = new Set([
  'event',
  'expectedHeadSha',
  'body',
  REPO_SELECTOR_KEY,
]);
const STATE_ALLOWED_KEYS = new Set(['action', REPO_SELECTOR_KEY]);
const LABELS_ALLOWED_KEYS = new Set(['add', 'remove', REPO_SELECTOR_KEY]);
const RERUN_ALLOWED_KEYS = new Set([
  'expectedHeadSha',
  'runIds',
  REPO_SELECTOR_KEY,
]);
const MERGE_ALLOWED_KEYS = new Set([
  'method',
  'expectedHeadSha',
  'commitTitle',
  'commitMessage',
  REPO_SELECTOR_KEY,
]);
const DISABLE_AUTO_MERGE_ALLOWED_KEYS = new Set([REPO_SELECTOR_KEY]);
const UPDATE_BRANCH_ALLOWED_KEYS = new Set([
  'expectedHeadSha',
  REPO_SELECTOR_KEY,
]);
const DISMISS_REVIEW_ALLOWED_KEYS = new Set(['message', REPO_SELECTOR_KEY]);

interface ValidatedMergeRequestBody {
  method: GitHubPullRequestMergeMethod;
  expectedHeadSha: string;
  commitTitle?: string;
  commitMessage?: string;
}

export function sendInvalidAction(
  res: Response,
  message: string,
  code = 'invalid_pr_action',
): void {
  res.status(400).json({ error: message, code });
}

export function parseObjectBody(
  req: Request,
  res: Response,
): Record<string, unknown> | null {
  if (
    req.body !== undefined &&
    (typeof req.body !== 'object' ||
      req.body === null ||
      Array.isArray(req.body))
  ) {
    sendInvalidAction(res, 'Request body must be a JSON object');
    return null;
  }
  return safeBody(req);
}

export function rejectUnknownKeys(
  body: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  res: Response,
): boolean {
  const unknownKeys = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknownKeys.length > 0) {
    sendInvalidAction(
      res,
      `Unknown fields in request body: ${unknownKeys.join(', ')}`,
    );
    return false;
  }
  return true;
}

export function parseRepoSelector(
  req: Request,
  body: Record<string, unknown> | undefined,
  res: Response,
): { kind: 'ok'; repo?: string } | { kind: 'error' } {
  let raw: unknown = body?.[REPO_SELECTOR_KEY];
  if (raw === undefined) raw = req.query[REPO_SELECTOR_KEY];
  if (raw === undefined) return { kind: 'ok' };
  if (typeof raw !== 'string' || raw === '') {
    sendInvalidAction(
      res,
      'repo must be a non-empty [host/]owner/repo slug',
      'invalid_pr_reference',
    );
    return { kind: 'error' };
  }
  return { kind: 'ok', repo: raw };
}

export function resolveTrustedRuntimeOrRespond(
  deps: WorkspaceGitHubPrActionsRouteDeps,
  req: Request,
  res: Response,
  route: string,
): WorkspaceRuntime | null {
  const runtime = resolveWorkspaceRuntimeFromParam(
    deps.workspaceRegistry,
    req,
    res,
  );
  if (!runtime) return null;
  if (!requireTrustedWorkspaceRuntime(runtime, res)) return null;
  try {
    runtime.generationGuard?.assertOpen();
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return null;
    deps.sendBridgeError(res, err, { route });
    return null;
  }
  if (res.writableEnded || res.destroyed) return null;
  return runtime;
}

export function assertRuntimeOpenOrRespond(
  deps: WorkspaceGitHubPrActionsRouteDeps,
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

export function sendMappedActionFailure(
  res: Response,
  runtime: WorkspaceRuntime,
  reason: Parameters<typeof mapActionFailureToHttp>[0],
  message: string,
  binary: string | undefined,
  isMutation: boolean,
): void {
  sendActionError(
    res,
    mapActionFailureToHttp(reason, message, runtime.workspaceCwd, {
      ...(binary !== undefined ? { binary } : {}),
      isMutation,
    }),
  );
}

async function resolvePrUrlForAction(
  deps: WorkspaceGitHubPrActionsRouteDeps,
  resolvePullRequestUrl: typeof resolveWorkspacePullRequestUrl,
  isAllowedHost: typeof isAllowedPrSelectorHost,
  req: Request,
  res: Response,
  runtime: WorkspaceRuntime,
  route: string,
  prNumber: number,
  repo: string | undefined,
  signal: AbortSignal,
): Promise<{ cwd: string; url: string } | null> {
  const cwd = await resolveSessionManagedGitCwdForRoute(
    req,
    res,
    runtime,
    route,
    deps.sendBridgeError,
    { materialize: false },
  );
  if (cwd === undefined) return null;
  if (signal.aborted || res.writableEnded || res.destroyed) return null;

  const env = runtime.env.effectiveEnv;
  let canonicalRepo: string | undefined;
  if (repo !== undefined) {
    const repoHost = ghRepoArgHost(repo);
    if (repoHost !== undefined) {
      const allowed = await isAllowedHost(repoHost, cwd, env);
      if (signal.aborted || res.writableEnded || res.destroyed) return null;
      if (!allowed) {
        sendInvalidAction(
          res,
          'pull request host is not configured for this workspace',
          'invalid_pr_reference',
        );
        return null;
      }
    } else if (isSafeGhRepoArg(repo)) {
      const ghHost = env?.['GH_HOST']?.trim();
      if (!ghHost) {
        const remoteUrl = await fetchRemoteWebUrl(cwd, env);
        if (signal.aborted || res.writableEnded || res.destroyed) return null;
        let remoteHost: string | undefined;
        if (remoteUrl !== undefined) {
          try {
            remoteHost = canonicalGhRepoHost(new URL(remoteUrl).host);
          } catch {
            remoteHost = undefined;
          }
        }
        if (remoteHost !== undefined && remoteHost !== 'github.com') {
          sendInvalidAction(
            res,
            'repo must include the workspace host when the workspace remote is not github.com',
            'invalid_pr_reference',
          );
          return null;
        }
      }
    }
    canonicalRepo = canonicalGhRepoArg(repo) ?? repo;
  }

  const resolved = await resolvePullRequestUrl(cwd, prNumber, {
    ...(canonicalRepo !== undefined ? { repo: canonicalRepo } : {}),
    env,
    signal,
  });
  if (signal.aborted || res.writableEnded || res.destroyed) return null;
  if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return null;
  if (res.writableEnded || res.destroyed) return null;
  if (resolved.kind === 'error') {
    sendMappedActionFailure(
      res,
      runtime,
      resolved.reason,
      resolved.message,
      resolved.binary,
      false,
    );
    return null;
  }
  const target = parseGitHubPullRequestTarget(resolved.url);
  if (!target || target.number !== prNumber) {
    sendMappedActionFailure(
      res,
      runtime,
      'failed',
      'GitHub returned an invalid pull request URL.',
      undefined,
      false,
    );
    return null;
  }
  const allowed = await isAllowedHost(target.host, cwd, env);
  if (signal.aborted || res.writableEnded || res.destroyed) return null;
  if (!allowed) {
    sendInvalidAction(
      res,
      'pull request host is not configured for this workspace',
      'invalid_pr_reference',
    );
    return null;
  }
  if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return null;
  return { cwd, url: resolved.url };
}

export async function executeResolvedPrAction(
  deps: WorkspaceGitHubPrActionsRouteDeps,
  resolvePullRequestUrl: typeof resolveWorkspacePullRequestUrl,
  isAllowedHost: typeof isAllowedPrSelectorHost,
  req: Request,
  res: Response,
  runtime: WorkspaceRuntime,
  route: string,
  prNumber: number,
  repo: string | undefined,
  run: (target: {
    cwd: string;
    url: string;
    signal: AbortSignal;
  }) => Promise<void>,
): Promise<void> {
  const abortScope = createRequestAbortScope(res);
  try {
    const resolved = await resolvePrUrlForAction(
      deps,
      resolvePullRequestUrl,
      isAllowedHost,
      req,
      res,
      runtime,
      route,
      prNumber,
      repo,
      abortScope.signal,
    );
    if (!resolved) return;
    await run({
      cwd: resolved.cwd,
      url: resolved.url,
      signal: abortScope.signal,
    });
  } catch (err) {
    if (abortScope.signal.aborted || res.writableEnded || res.destroyed) return;
    if (sendGenerationClosedError(res, err)) return;
    deps.sendBridgeError(res, err, { route });
  } finally {
    abortScope.dispose();
  }
}

function parseMergeBodyFromObject(
  body: Record<string, unknown>,
  res: Response,
): ValidatedMergeRequestBody | null {
  if (!rejectUnknownKeys(body, MERGE_ALLOWED_KEYS, res)) return null;

  const method = body['method'];
  if (!isValidGitHubMergeMethod(method)) {
    sendInvalidAction(
      res,
      '`method` must be one of `merge`, `squash`, or `rebase`',
    );
    return null;
  }

  const rawHeadSha = body['expectedHeadSha'];
  if (
    typeof rawHeadSha !== 'string' ||
    !isValidGitHubFullHeadSha(rawHeadSha.trim())
  ) {
    sendInvalidAction(
      res,
      '`expectedHeadSha` must be a full 40- or 64-character git commit SHA',
    );
    return null;
  }
  const expectedHeadSha = rawHeadSha.trim();

  const rawTitle = body['commitTitle'];
  let commitTitle: string | undefined;
  if (rawTitle !== undefined) {
    if (typeof rawTitle !== 'string') {
      sendInvalidAction(res, '`commitTitle` must be a string');
      return null;
    }
    if (rawTitle.trim().length > 0) {
      if (method === 'rebase') {
        sendInvalidAction(
          res,
          'Custom `commitTitle` is not supported for rebase merges',
        );
        return null;
      }
      const normalized = normalizeMergeCommitTitle(rawTitle);
      if (!normalized) {
        sendInvalidAction(
          res,
          `\`commitTitle\` must be 1..${GITHUB_PR_MERGE_TITLE_MAX} characters without control characters or line breaks`,
        );
        return null;
      }
      commitTitle = normalized;
    }
  }

  const rawMessage = body['commitMessage'];
  let commitMessage: string | undefined;
  if (rawMessage !== undefined) {
    if (typeof rawMessage !== 'string') {
      sendInvalidAction(res, '`commitMessage` must be a string');
      return null;
    }
    if (method === 'rebase') {
      if (rawMessage.trim().length > 0) {
        sendInvalidAction(
          res,
          'Custom `commitMessage` is not supported for rebase merges',
        );
        return null;
      }
    } else {
      const normalized = normalizeMergeCommitMessage(rawMessage);
      if (normalized === undefined) {
        sendInvalidAction(
          res,
          `\`commitMessage\` must be at most ${GITHUB_PR_MERGE_MESSAGE_MAX} characters without disallowed control characters`,
        );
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

export function registerWorkspaceGitHubPrActionsRoutes(
  app: Application,
  deps: WorkspaceGitHubPrActionsRouteDeps,
): void {
  const submitReview = deps.submitReview ?? submitGitHubPullRequestReview;
  const changeState = deps.changeState ?? changeGitHubPullRequestState;
  const updateLabels = deps.updateLabels ?? updateGitHubPullRequestLabels;
  const rerunFailedChecks =
    deps.rerunFailedChecks ?? rerunGitHubPullRequestFailedChecks;
  const resolvePullRequestUrl =
    deps.resolvePullRequestUrl ?? resolveWorkspacePullRequestUrl;
  const getMergeInfo = deps.getMergeInfo ?? fetchGitHubPullRequestMergeInfo;
  const mergePr = deps.mergePr ?? mergeGitHubPullRequest;
  const enableAutoMerge =
    deps.enableAutoMerge ?? enableGitHubPullRequestAutoMerge;
  const disableAutoMerge =
    deps.disableAutoMerge ?? disableGitHubPullRequestAutoMerge;
  const updateBranch = deps.updateBranch ?? updateGitHubPullRequestBranch;
  const listBlockingReviews =
    deps.listBlockingReviews ?? fetchGitHubPullRequestBlockingReviews;
  const dismissReview = deps.dismissReview ?? dismissGitHubPullRequestReview;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;

  app.post(
    '/workspaces/:workspace/github/prs/:number/review',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/review';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, REVIEW_ALLOWED_KEYS, res)) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      const event = body['event'];
      if (!isValidGitHubPullRequestReviewEvent(event)) {
        sendInvalidAction(
          res,
          '`event` must be one of `APPROVE`, `REQUEST_CHANGES`, or `COMMENT`',
        );
        return;
      }
      const rawHeadSha = body['expectedHeadSha'];
      if (
        typeof rawHeadSha !== 'string' ||
        !isValidGitHubFullHeadSha(rawHeadSha.trim())
      ) {
        sendInvalidAction(
          res,
          '`expectedHeadSha` must be a full 40- or 64-character git commit SHA',
        );
        return;
      }
      const expectedHeadSha = rawHeadSha.trim();
      const rawBody = body['body'];
      if (rawBody !== undefined && typeof rawBody !== 'string') {
        sendInvalidAction(res, '`body` must be a string');
        return;
      }
      const validatedBody = validateGitHubPullRequestReviewBody(event, rawBody);
      if (validatedBody.kind === 'error') {
        sendInvalidAction(res, validatedBody.message);
        return;
      }

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await submitReview(url, cwd, {
            event,
            expectedHeadSha,
            ...(validatedBody.body !== undefined
              ? { body: validatedBody.body }
              : {}),
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            reviewed: true,
            ...(outcome.reviewId !== undefined
              ? { reviewId: outcome.reviewId }
              : {}),
            state: outcome.state,
            ...(outcome.commitSha !== undefined
              ? { commitSha: outcome.commitSha }
              : {}),
            ...(outcome.htmlUrl !== undefined
              ? { htmlUrl: outcome.htmlUrl }
              : {}),
          });
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/state',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/state';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, STATE_ALLOWED_KEYS, res)) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;
      const action = body['action'];
      if (!isValidGitHubPullRequestStateAction(action)) {
        sendInvalidAction(
          res,
          '`action` must be one of `close`, `reopen`, `ready`, or `draft`',
        );
        return;
      }

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await changeState(url, cwd, {
            action,
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            action: outcome.action,
            state: outcome.state,
            isDraft: outcome.isDraft,
          });
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/labels',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/labels';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, LABELS_ALLOWED_KEYS, res)) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      let add: string[] | undefined;
      let remove: string[] | undefined;
      for (const field of ['add', 'remove'] as const) {
        const raw = body[field];
        if (raw === undefined) continue;
        if (!Array.isArray(raw)) {
          sendInvalidAction(
            res,
            `\`${field}\` must be an array of label names`,
          );
          return;
        }
        if (raw.length > GITHUB_PR_LABELS_MAX) {
          sendInvalidAction(
            res,
            `At most ${GITHUB_PR_LABELS_MAX} labels may be changed per request`,
          );
          return;
        }
        const labels: string[] = [];
        for (const entry of raw) {
          if (typeof entry !== 'string') {
            sendInvalidAction(
              res,
              `\`${field}\` must be an array of label names`,
            );
            return;
          }
          const normalized = normalizeGitHubPullRequestLabelName(entry);
          if (!normalized) {
            sendInvalidAction(
              res,
              `Label names must be 1..${GITHUB_PR_LABEL_NAME_MAX} characters without control characters`,
            );
            return;
          }
          labels.push(normalized);
        }
        if (field === 'add') add = labels;
        else remove = labels;
      }
      const addKeys = new Set(add?.map((label) => label.toLowerCase()));
      const removeKeys = new Set(remove?.map((label) => label.toLowerCase()));
      if (addKeys.size === 0 && removeKeys.size === 0) {
        sendInvalidAction(res, 'Provide at least one label to add or remove');
        return;
      }
      const overlap = (add ?? []).filter((label) =>
        removeKeys.has(label.toLowerCase()),
      );
      if (overlap.length > 0) {
        sendInvalidAction(
          res,
          `Labels cannot be both added and removed: ${overlap.join(', ')}`,
        );
        return;
      }
      if (addKeys.size + removeKeys.size > GITHUB_PR_LABELS_MAX) {
        sendInvalidAction(
          res,
          `At most ${GITHUB_PR_LABELS_MAX} labels may be changed per request`,
        );
        return;
      }

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await updateLabels(url, cwd, {
            ...(add !== undefined ? { add } : {}),
            ...(remove !== undefined ? { remove } : {}),
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            const mapped = mapActionFailureToHttp(
              outcome.reason,
              outcome.message,
              runtime.workspaceCwd,
              {
                ...(outcome.binary !== undefined
                  ? { binary: outcome.binary }
                  : {}),
                isMutation: true,
              },
            );
            res.status(mapped.status).json({
              error: mapped.message,
              code: mapped.code,
              retryable: mapped.retryable,
              ...(outcome.removed !== undefined
                ? { removed: outcome.removed }
                : {}),
              ...(outcome.currentLabels !== undefined
                ? { currentLabels: outcome.currentLabels }
                : {}),
            });
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            added: outcome.added,
            removed: outcome.removed,
            ...(outcome.currentLabels !== undefined
              ? { currentLabels: outcome.currentLabels }
              : {}),
          });
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/rerun-failed-checks',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/rerun-failed-checks';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, RERUN_ALLOWED_KEYS, res)) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      const rawHeadSha = body['expectedHeadSha'];
      if (
        typeof rawHeadSha !== 'string' ||
        !isValidGitHubFullHeadSha(rawHeadSha.trim())
      ) {
        sendInvalidAction(
          res,
          '`expectedHeadSha` must be a full 40- or 64-character git commit SHA',
        );
        return;
      }
      const expectedHeadSha = rawHeadSha.trim();
      let runIds: string[] | undefined;
      const rawRunIds = body['runIds'];
      if (rawRunIds !== undefined) {
        if (!Array.isArray(rawRunIds) || rawRunIds.length === 0) {
          sendInvalidAction(
            res,
            '`runIds` must be a non-empty array of workflow run ids',
          );
          return;
        }
        if (rawRunIds.length > GITHUB_PR_RERUN_MAX) {
          sendInvalidAction(
            res,
            `At most ${GITHUB_PR_RERUN_MAX} workflow run ids may be requested`,
          );
          return;
        }
        const normalized: string[] = [];
        for (const entry of rawRunIds) {
          if (typeof entry !== 'string') {
            sendInvalidAction(
              res,
              '`runIds` must contain positive numeric workflow run ids',
            );
            return;
          }
          const trimmed = entry.trim();
          if (!isValidGitHubWorkflowRunId(trimmed)) {
            sendInvalidAction(
              res,
              '`runIds` must contain positive numeric workflow run ids',
            );
            return;
          }
          normalized.push(trimmed);
        }
        runIds = normalized;
      }

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await rerunFailedChecks(url, cwd, {
            expectedHeadSha,
            ...(runIds !== undefined ? { runIds } : {}),
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            headSha: outcome.headSha,
            rerunRunIds: outcome.rerunRunIds,
            skippedRunIds: outcome.skippedRunIds,
            failedRuns: outcome.failedRuns.map((failedRun) => ({
              runId: failedRun.runId,
              message: sanitizeGitHubPrErrorMessage(
                failedRun.message,
                runtime.workspaceCwd,
              ),
            })),
          });
        },
      );
    },
  );

  app.get(
    '/workspaces/:workspace/github/prs/:number/merge-info',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/github/prs/:number/merge-info';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const repoResult = parseRepoSelector(req, undefined, res);
      if (repoResult.kind === 'error') return;
      applyReadHeaders(res);

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await getMergeInfo(url, cwd, {
            env: runtime.env.effectiveEnv,
            signal,
          });
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              false,
            );
            return;
          }
          const { kind: _kind, ...info } = outcome;
          res.status(200).json(info);
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/merge',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/merge';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      const mergeBody = parseMergeBodyFromObject(body, res);
      if (!mergeBody) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await mergePr(url, cwd, {
            ...mergeBody,
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            merged: true,
            method: outcome.method,
            ...(outcome.sha !== undefined ? { sha: outcome.sha } : {}),
            message: outcome.message,
          });
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/auto-merge',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/auto-merge';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      const mergeBody = parseMergeBodyFromObject(body, res);
      if (!mergeBody) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await enableAutoMerge(url, cwd, {
            ...mergeBody,
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            autoMergeEnabled: true,
            method: outcome.method,
            ...(outcome.enabledAt !== undefined
              ? { enabledAt: outcome.enabledAt }
              : {}),
          });
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/auto-merge/disable',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/auto-merge/disable';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, DISABLE_AUTO_MERGE_ALLOWED_KEYS, res)) {
        return;
      }
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await disableAutoMerge(url, cwd, {
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({ autoMergeDisabled: true });
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/update-branch',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/update-branch';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, UPDATE_BRANCH_ALLOWED_KEYS, res)) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      const rawHeadSha = body['expectedHeadSha'];
      if (
        typeof rawHeadSha !== 'string' ||
        !isValidGitHubFullHeadSha(rawHeadSha.trim())
      ) {
        sendInvalidAction(
          res,
          '`expectedHeadSha` must be a full 40- or 64-character git commit SHA',
        );
        return;
      }
      const expectedHeadSha = rawHeadSha.trim().toLowerCase();

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await updateBranch(url, cwd, {
            expectedHeadSha,
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            updated: true,
            message: outcome.message,
          });
        },
      );
    },
  );

  app.get(
    '/workspaces/:workspace/github/prs/:number/blocking-reviews',
    async (req, res) => {
      const route =
        'GET /workspaces/:workspace/github/prs/:number/blocking-reviews';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const repoResult = parseRepoSelector(req, undefined, res);
      if (repoResult.kind === 'error') return;
      applyReadHeaders(res);

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await listBlockingReviews(url, cwd, {
            env: runtime.env.effectiveEnv,
            signal,
          });
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              false,
            );
            return;
          }
          res.status(200).json({
            state: outcome.state,
            ...(outcome.headSha ? { headSha: outcome.headSha } : {}),
            ...(outcome.viewerLogin
              ? { viewerLogin: outcome.viewerLogin }
              : {}),
            reviews: outcome.reviews,
            ...(outcome.truncated ? { truncated: true } : {}),
          });
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/reviews/:reviewId/dismiss',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/reviews/:reviewId/dismiss';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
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
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, DISMISS_REVIEW_ALLOWED_KEYS, res)) return;
      const repoResult = parseRepoSelector(req, body, res);
      if (repoResult.kind === 'error') return;

      const normalizedMessage =
        typeof body['message'] === 'string'
          ? normalizeDismissReviewMessage(body['message'])
          : undefined;
      if (!normalizedMessage) {
        sendInvalidAction(
          res,
          `\`message\` must be 1..${GITHUB_PR_DISMISS_MESSAGE_MAX} characters without control characters`,
        );
        return;
      }

      await executeResolvedPrAction(
        deps,
        resolvePullRequestUrl,
        isAllowedHost,
        req,
        res,
        runtime,
        route,
        prNumber,
        repoResult.repo,
        async ({ cwd, url, signal }) => {
          const outcome = await dismissReview(url, cwd, {
            reviewId: rawReviewId,
            message: normalizedMessage,
            env: runtime.env.effectiveEnv,
            signal,
          });
          deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          if (signal.aborted || res.writableEnded || res.destroyed) return;
          if (outcome.kind === 'error') {
            sendMappedActionFailure(
              res,
              runtime,
              outcome.reason,
              outcome.message,
              outcome.binary,
              true,
            );
            return;
          }
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          res.status(200).json({
            dismissed: true,
            reviewId: outcome.reviewId,
          });
        },
      );
    },
  );
}
