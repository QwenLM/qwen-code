/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import type { Request, Response } from 'express';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { FsError } from '../fs/errors.js';
import { parseCallerSuppliedSessionId } from '../support/config/session-id.js';
import {
  getActiveWorkspaceRuntime,
  type WorkspaceRegistry,
} from '../workspace-registry.js';
import {
  resolveSessionManagedGitCwd,
  resolveTrustedRuntime,
  setWorkspaceRouteContext,
} from '../workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';

export async function resolveFileScope(
  req: Request,
  res: Response,
  registry: WorkspaceRegistry,
): Promise<boolean> {
  res.set('Cache-Control', 'no-store');
  const runtime = resolveTrustedRuntime(registry, req, res);
  if (!runtime) return false;
  const { cwd, sessionId, workspaceGeneration } = req.query;
  const factory = runtime.routeFileSystemFactory;
  const reject = () => {
    res.status(403).json({ code: 'file_scope_unavailable' });
    return false;
  };
  if (
    runtime.provenance === 'live-conversation' ||
    req.params['workspace'] !== runtime.workspaceId ||
    !runtime.generationGuard?.id ||
    workspaceGeneration !== runtime.generationGuard.id ||
    !factory.forFileScope ||
    factory.sshWorkspace ||
    typeof cwd !== 'string' ||
    typeof sessionId !== 'string' ||
    (sessionId !== 'draft' &&
      parseCallerSuppliedSessionId(sessionId).kind !== 'valid')
  )
    return reject();

  try {
    const sessions =
      sessionId === 'draft'
        ? undefined
        : createWorkspaceRuntimeSessionService(runtime);
    const stale = new FsError(
      'permission_denied',
      'File scope is no longer active',
    );
    let worktree = false;
    if (sessions) {
      const owner = registry.resolveLiveSessionOwner(sessionId);
      if (owner.kind !== 'found' || owner.runtime !== runtime) throw stale;
      worktree = Boolean(
        runtime.bridge.getSessionExecutionSnapshot(sessionId).worktree,
      );
    }
    const assertOwner = () => {
      const entry = registry.getEntryByWorkspaceId(runtime.workspaceId);
      if (
        !runtime.trusted ||
        !entry ||
        getActiveWorkspaceRuntime(entry) !== runtime
      )
        throw stale;
      if (!sessions) {
        if (cwd !== runtime.workspaceCwd) throw stale;
        return;
      }
      const owner = registry.resolveLiveSessionOwner(sessionId);
      if (owner.kind !== 'found' || owner.runtime !== runtime) throw stale;
      const snapshot = runtime.bridge.getSessionExecutionSnapshot(sessionId);
      if (
        snapshot.workspaceCwd !== runtime.workspaceCwd ||
        snapshot.effectiveCwd !== cwd ||
        snapshot.worktree?.path !== (worktree ? cwd : undefined) ||
        lstatSync(
          sessions.getWorktreeSessionPathForArchiveState(sessionId, 'archived'),
          { throwIfNoEntry: false },
        ) ||
        (!worktree &&
          lstatSync(sessions.getWorktreeSessionPath(sessionId), {
            throwIfNoEntry: false,
          }))
      )
        throw stale;
    };
    assertOwner();
    const cwdStat = lstatSync(cwd, { bigint: true });
    if (!cwdStat.isDirectory()) return reject();
    const evidence =
      worktree && sessions
        ? [
            sessions.getWorktreeSessionPath(sessionId),
            path.join(cwd, '.qwen-session'),
            path.join(cwd, '.git'),
          ].map((file) => ({ file, before: lstatSync(file, { bigint: true }) }))
        : [];
    const assertCurrent = (resolved?: string) => {
      assertOwner();
      try {
        const nowCwd = lstatSync(cwd, { bigint: true, throwIfNoEntry: false });
        if (nowCwd?.ino !== cwdStat.ino || nowCwd.dev !== cwdStat.dev)
          throw stale;
        if (resolved && realpathSync.native(resolved) !== resolved) throw stale;
        for (const { file, before } of evidence) {
          const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
          if (
            now?.ino !== before.ino ||
            now.dev !== before.dev ||
            now.ctimeNs !== before.ctimeNs
          )
            throw stale;
        }
      } catch (error) {
        if (error === stale) throw error;
        throw stale;
      }
    };
    if (worktree) {
      if ((await resolveSessionManagedGitCwd(req, runtime, true)) !== cwd)
        return reject();
    } else {
      const realWorkspace = await realpath(runtime.workspaceCwd);
      if (!sessions) {
        if (realWorkspace !== cwd) return reject();
      } else {
        const realCwd = await realpath(cwd);
        if (realCwd !== cwd || !isWithinRoot(realCwd, realWorkspace))
          return reject();
      }
    }
    assertCurrent();
    setWorkspaceRouteContext(req, {
      runtime,
      routePrefix: `${req.method} /workspaces/:workspace/files`,
      fileScope: { cwd, factory: factory.forFileScope(cwd), assertCurrent },
    });
    return true;
  } catch {
    return reject();
  }
}
