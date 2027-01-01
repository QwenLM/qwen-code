/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Response } from 'express';
import {
  getGitWorkingTreeStatus,
  type GitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import {
  listGitWorktrees,
  type GitWorktreeEntry,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { sendGitError } from './workspace-git-branches.js';

export const MAX_WORKTREE_STATUS_BATCH_PATHS = 512;
export const WORKTREE_STATUS_PROBE_CONCURRENCY = 8;

export interface WorktreeStatusWireFields {
  path: string;
  available: true;
  branch: string | null;
  detached: boolean;
  hasHead: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  ahead: number;
  behind: number;
}

export function worktreeStatusWireFields(
  path: string,
  status: GitWorkingTreeStatus,
): WorktreeStatusWireFields {
  return {
    path,
    available: true,
    branch: status.branch,
    detached: status.detached,
    hasHead: status.hasHead,
    staged: status.staged,
    unstaged: status.unstaged,
    untracked: status.untracked,
    conflicted: status.conflicted,
    ahead: status.ahead,
    behind: status.behind,
  };
}

type BatchStatusWireItem =
  | WorktreeStatusWireFields
  | { path: string; available: false }
  | { path: string; error: 'status_unavailable' };

function sendInvalid(res: Response, code: string, error: string): void {
  res.status(400).json({ error, code });
}

/**
 * Workspace-scoped: lists the repository once, validates every requested path
 * against that single listing, then probes readable checkouts with bounded
 * concurrency. Requesting paths from another repository or outside the
 * listing never reaches git status.
 */
export function registerWorkspaceGitWorktreeStatusesRoute(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    isReadableCheckout: (entry: GitWorktreeEntry) => Promise<boolean>;
  },
): void {
  app.post(
    '/workspaces/:workspace/git/worktrees/statuses',
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/worktrees/statuses';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const body = safeBody(req);
      const rawPaths = body['paths'];
      if (!Array.isArray(rawPaths)) {
        sendInvalid(res, 'invalid_paths', 'paths must be an array');
        return;
      }
      if (rawPaths.length > MAX_WORKTREE_STATUS_BATCH_PATHS) {
        sendInvalid(
          res,
          'too_many_paths',
          `paths may contain at most ${MAX_WORKTREE_STATUS_BATCH_PATHS} entries`,
        );
        return;
      }
      const paths: string[] = [];
      for (const raw of rawPaths) {
        if (typeof raw !== 'string' || raw.length === 0) {
          sendInvalid(
            res,
            'invalid_paths',
            'every path must be a non-empty string',
          );
          return;
        }
        paths.push(raw);
      }
      try {
        applyReadHeaders(res);
        const entries = await listGitWorktrees(
          runtime.workspaceCwd,
          runtime.env.effectiveEnv,
        );
        const entriesByPath = new Map(
          entries.map((entry) => [entry.path, entry]),
        );
        const uniquePaths = [...new Set(paths)];
        const itemsByPath = new Map<string, BatchStatusWireItem>();
        let nextIndex = 0;
        const probe = async (requestedPath: string) => {
          const entry = entriesByPath.get(requestedPath);
          if (!entry || !(await deps.isReadableCheckout(entry))) {
            return { path: requestedPath, available: false } as const;
          }
          try {
            const status = await getGitWorkingTreeStatus(entry.path, {
              env: runtime.env.effectiveEnv,
              lightweight: true,
            });
            return status
              ? worktreeStatusWireFields(requestedPath, status)
              : ({ path: requestedPath, available: false } as const);
          } catch {
            return {
              path: requestedPath,
              error: 'status_unavailable',
            } as const;
          }
        };
        const worker = async (): Promise<void> => {
          while (nextIndex < uniquePaths.length) {
            const requestedPath = uniquePaths[nextIndex] as string;
            nextIndex += 1;
            itemsByPath.set(requestedPath, await probe(requestedPath));
          }
        };
        await Promise.all(
          Array.from(
            {
              length: Math.min(
                WORKTREE_STATUS_PROBE_CONCURRENCY,
                uniquePaths.length,
              ),
            },
            () => worker(),
          ),
        );
        runtime.generationGuard?.assertOpen();
        res.status(200).json({
          v: 1,
          items: paths.map((requestedPath) => itemsByPath.get(requestedPath)),
        });
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        await sendGitError(
          res,
          err,
          route,
          deps.sendBridgeError,
          runtime.workspaceCwd,
        );
      }
    },
  );
}
