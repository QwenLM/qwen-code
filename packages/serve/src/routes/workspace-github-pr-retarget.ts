/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import {
  fetchGitHubPullRequestRetargetInfo,
  isValidGitHubBaseBranchName,
  retargetGitHubPullRequestBase,
} from '@qwen-code/qwen-code-core/utils/github-pr-retarget.js';
import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { parsePrNumberParam } from './session-pr-actions-route.js';
import {
  assertRuntimeOpenOrRespond,
  executeResolvedPrAction,
  parseObjectBody,
  parseRepoSelector,
  rejectUnknownKeys,
  resolveTrustedRuntimeOrRespond,
  sendInvalidAction,
  sendMappedActionFailure,
  type WorkspaceGitHubPrActionsRouteDeps,
} from './workspace-github-pr-actions.js';

export const WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY =
  'workspace_github_pr_retarget' as const;

const RETARGET_ALLOWED_KEYS = new Set([
  'baseBranch',
  'expectedBaseRefName',
  'repo',
]);

export interface WorkspaceGitHubPrRetargetRouteDeps
  extends Pick<
    WorkspaceGitHubPrActionsRouteDeps,
    | 'workspaceRegistry'
    | 'sendBridgeError'
    | 'mutate'
    | 'resolvePullRequestUrl'
    | 'isAllowedHost'
    | 'onPrMutated'
  > {
  getRetargetInfo?: typeof fetchGitHubPullRequestRetargetInfo;
  retargetPr?: typeof retargetGitHubPullRequestBase;
}

export function registerWorkspaceGitHubPrRetargetRoutes(
  app: Application,
  deps: WorkspaceGitHubPrRetargetRouteDeps,
): void {
  const resolvePullRequestUrl =
    deps.resolvePullRequestUrl ?? resolveWorkspacePullRequestUrl;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;
  const getRetargetInfo =
    deps.getRetargetInfo ?? fetchGitHubPullRequestRetargetInfo;
  const retargetPr = deps.retargetPr ?? retargetGitHubPullRequestBase;

  app.get(
    '/workspaces/:workspace/github/prs/:number/retarget-info',
    async (req, res) => {
      const route =
        'GET /workspaces/:workspace/github/prs/:number/retarget-info';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const repoResult = parseRepoSelector(req, undefined, res);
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
          const outcome = await getRetargetInfo(url, cwd, {
            env: runtime.env.effectiveEnv,
            signal,
          });
          if (signal.aborted || res.writableEnded || res.destroyed) return;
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
          if (!assertRuntimeOpenOrRespond(deps, runtime, res, route)) return;
          const { kind: _kind, ...info } = outcome;
          applyReadHeaders(res);
          res.status(200).json(info);
        },
      );
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/retarget',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/:number/retarget';
      const runtime = resolveTrustedRuntimeOrRespond(deps, req, res, route);
      if (!runtime) return;
      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;
      const body = parseObjectBody(req, res);
      if (!body) return;
      if (!rejectUnknownKeys(body, RETARGET_ALLOWED_KEYS, res)) return;

      const rawBase = body['baseBranch'];
      if (
        typeof rawBase !== 'string' ||
        !isValidGitHubBaseBranchName(rawBase.trim())
      ) {
        sendInvalidAction(res, '`baseBranch` must be a valid git branch name');
        return;
      }
      const rawExpected = body['expectedBaseRefName'];
      if (
        typeof rawExpected !== 'string' ||
        !isValidGitHubBaseBranchName(rawExpected.trim())
      ) {
        sendInvalidAction(
          res,
          '`expectedBaseRefName` must be a valid git branch name',
        );
        return;
      }
      const baseBranch = rawBase.trim();
      const expectedBaseRefName = rawExpected.trim();
      if (baseBranch === expectedBaseRefName) {
        sendInvalidAction(
          res,
          '`baseBranch` must differ from `expectedBaseRefName`',
        );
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
          const outcome = await retargetPr(url, cwd, {
            baseBranch,
            expectedBaseRefName,
            env: runtime.env.effectiveEnv,
            signal,
          });
          if (outcome.kind === 'ok') {
            deps.onPrMutated?.(runtime.workspaceCwd, prNumber);
          }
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
            retargeted: true,
            previousBaseRefName: outcome.previousBaseRefName,
            baseRefName: outcome.baseRefName,
            ...(outcome.headRefName !== undefined
              ? { headRefName: outcome.headRefName }
              : {}),
          });
        },
      );
    },
  );
}
