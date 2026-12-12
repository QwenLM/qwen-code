/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import {
  getGitWorkingTreeStatus,
  type GitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { SendBridgeError } from '../server/error-response.js';
import type {
  WorkspaceGitState,
  WorkspaceGitStatus,
} from '../workspace-git-state.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { parseCallerSuppliedSessionId } from '@qwen-code/serve/support/config/session-id.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  isBranchWorktreeCreationSupported,
  resolveBranchWorktreeBaseCheckout,
} from '../branch-worktree-preparation.js';
import { readRuntimeWorktreeRoot } from '../server/worktree-root.js';
import {
  resolveSessionManagedGitCwdForRoute,
  resolveTrustedRuntime,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import { getGitIgnoredPaths, isGitIgnorePaths } from '../server/git-ignored.js';
import { safeBody } from '../server/request-helpers.js';
import { matchesIfNoneMatch } from '../server/if-none-match.js';
import { applyReadHeaders } from './workspace-file-read.js';

const WORKTREE_GIT_CACHE_TTL_MS = 2_000;
const WORKTREE_GIT_CACHE_MAX_ENTRIES = 64;

type TtlLruEntry<T> = { value: T; expiresAt: number } | { promise: Promise<T> };

interface WorktreeGitStatusSnapshot {
  status: GitWorkingTreeStatus | null;
  computedAt: number;
}

class TtlLruCache<T> {
  private readonly entries = new Map<string, TtlLruEntry<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  get(key: string, load: () => Promise<T>, force = false): Promise<T> {
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      if ('promise' in cached) return cached.promise;
      if (!force && cached.expiresAt > Date.now()) {
        return Promise.resolve(cached.value);
      }
    }

    const promise = load();
    const entry: TtlLruEntry<T> = { promise };
    this.set(key, entry);
    void promise.then(
      (value) => {
        // An entry evicted while its Git process was running must stay out.
        if (this.entries.get(key) === entry) {
          this.set(key, {
            value,
            expiresAt: Date.now() + this.ttlMs,
          });
        }
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return promise;
  }

  private set(key: string, entry: TtlLruEntry<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

function sendWorkspaceGitStatus(
  req: Request,
  res: Response,
  status: WorkspaceGitStatus & { worktreeSupported?: boolean },
): void {
  const stableStatus = { ...status };
  delete stableStatus.computedAt;
  const etag = `W/"${createHash('sha256')
    .update(JSON.stringify(stableStatus))
    .digest('base64url')
    .slice(0, 22)}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  if (matchesIfNoneMatch(req.header('if-none-match'), etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).json(status);
}

export function registerWorkspaceGitRoutes(
  app: Application,
  deps: {
    boundWorkspace: string;
    bridge: AcpSessionBridge;
    gitState: WorkspaceGitState;
    sendBridgeError: SendBridgeError;
    isWorkspaceTrusted?: () => boolean;
    captureGenerationAssertion?: () => (() => void) | undefined;
  },
): void {
  app.get('/workspace/git', async (req, res) => {
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    try {
      assertGenerationOpen?.();
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'GET /workspace/git' });
      return;
    }
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    try {
      const wait = req.query['wait'] === '1';
      const status = await deps.gitState.getStatus(
        deps.boundWorkspace,
        deps.bridge,
        {
          wait,
        },
      );
      assertGenerationOpen?.();
      res.status(200).json(status);
    } catch (err) {
      deps.sendBridgeError(res, err, { route: 'GET /workspace/git' });
    }
  });
}

export function registerWorkspaceQualifiedGitRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    gitState: WorkspaceGitState;
    sendBridgeError: SendBridgeError;
    daemonEnv: Readonly<NodeJS.ProcessEnv>;
  },
): void {
  const worktreeStatusCache = new TtlLruCache<WorktreeGitStatusSnapshot>(
    WORKTREE_GIT_CACHE_TTL_MS,
    WORKTREE_GIT_CACHE_MAX_ENTRIES,
  );
  const worktreeSupportCache = new TtlLruCache<boolean>(
    WORKTREE_GIT_CACHE_TTL_MS,
    WORKTREE_GIT_CACHE_MAX_ENTRIES,
  );

  app.post('/workspaces/:workspace/git/check-ignore', async (req, res) => {
    applyReadHeaders(res);
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'POST /workspaces/:workspace/git/check-ignore';
    const paths = safeBody(req)['paths'];
    if (!isGitIgnorePaths(paths)) {
      res.status(400).json({ error: 'invalid_paths', code: 'invalid_paths' });
      return;
    }
    const cwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (cwd === undefined || res.destroyed) return;
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', onClose);
    try {
      runtime.generationGuard?.assertOpen();
      const ignoredPaths = await getGitIgnoredPaths(
        cwd,
        paths,
        runtime.env.effectiveEnv ??
          (runtime.env.mode === 'parent-process' ? deps.daemonEnv : {}),
        abort.signal,
      );
      runtime.generationGuard?.assertOpen();
      if (!res.destroyed) res.json({ v: 1, ignoredPaths });
    } catch (error) {
      if (!res.destroyed && !sendGenerationClosedError(res, error)) {
        res.status(503).json({
          code: 'git_ignore_unavailable',
          error: 'Git ignore status is unavailable',
        });
      }
    } finally {
      res.off('close', onClose);
    }
  });
  app.get('/workspaces/:workspace/git', async (req, res) => {
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/git';
    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
      return;
    }
    const gitCwd = await resolveSessionManagedGitCwdForRoute(
      req,
      res,
      runtime,
      route,
      deps.sendBridgeError,
    );
    if (gitCwd === undefined) return;
    const wait = req.query['wait'] === '1';
    let worktreeSupported: boolean | undefined;
    const parsedSessionId = parseCallerSuppliedSessionId(
      req.query['sessionId'],
    );
    if (parsedSessionId.kind === 'valid') {
      const sessionId = parsedSessionId.sessionId;
      try {
        const worktreeRoot = readRuntimeWorktreeRoot(runtime).normalized;
        const base = await resolveBranchWorktreeBaseCheckout({
          workspaceCwd: runtime.workspaceCwd,
          sessionId,
          snapshot: runtime.bridge.getSessionExecutionSnapshot(sessionId),
          sidecarPath:
            createWorkspaceRuntimeSessionService(
              runtime,
            ).getWorktreeSessionPath(sessionId),
          worktreeRoot,
        });
        worktreeSupported =
          base !== null &&
          (await worktreeSupportCache.get(
            JSON.stringify([
              base.repoTop,
              base.checkoutCwd,
              base.headCommit,
              base.branch,
              worktreeRoot,
            ]),
            () => isBranchWorktreeCreationSupported(base, worktreeRoot),
            wait,
          ));
      } catch {
        worktreeSupported = false;
      }
    }
    try {
      if (gitCwd !== runtime.workspaceCwd) {
        // This cache deliberately never enters WorkspaceGitState: an fs
        // watcher per worktree would remain alive for the daemon lifetime.
        const { status, computedAt } = await worktreeStatusCache
          .get(
            gitCwd,
            async () => {
              const status = await getGitWorkingTreeStatus(gitCwd).catch(
                () => null,
              );
              // Do not let a transient failure become a cached null branch.
              // Per-request retry is intentional: a negative cache would delay
              // recovery, and concurrent reads already share one in-flight probe.
              if (status === null) {
                throw new Error('worktree Git status unavailable');
              }
              return { status, computedAt: Date.now() };
            },
            wait,
          )
          .catch(() => ({ status: null, computedAt: Date.now() }));
        runtime.generationGuard?.assertOpen();
        sendWorkspaceGitStatus(
          req,
          res,
          status
            ? {
                v: 2,
                workspaceCwd: gitCwd,
                branch: status.branch ?? null,
                detached: status.detached,
                staged: status.staged,
                unstaged: status.unstaged,
                untracked: status.untracked,
                conflicted: status.conflicted,
                hasUpstream: status.hasUpstream,
                ahead: status.ahead,
                behind: status.behind,
                stashCount: status.stashCount,
                ...(status.operation ? { operation: status.operation } : {}),
                computedAt,
                ...(worktreeSupported !== undefined
                  ? { worktreeSupported }
                  : {}),
              }
            : {
                v: 2,
                workspaceCwd: gitCwd,
                branch: null,
                ...(worktreeSupported !== undefined
                  ? { worktreeSupported }
                  : {}),
              },
        );
      } else {
        const status = await deps.gitState.getStatus(gitCwd, runtime.bridge, {
          wait,
        });
        runtime.generationGuard?.assertOpen();
        sendWorkspaceGitStatus(req, res, {
          ...status,
          ...(worktreeSupported !== undefined ? { worktreeSupported } : {}),
        });
      }
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
    }
  });
}
