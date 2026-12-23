/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { Application } from 'express';
import { readWorktreeSessionMarker } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { gitEnv } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import {
  isSafeGitBaseRef,
  preflightMergeConflicts,
} from '@qwen-code/qwen-code-core/utils/git-conflict-preflight.js';
import {
  NO_EXEC_CONFIG,
  readFirstLineNoFollow,
} from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { assertWorktreeRootContainment } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { parseCallerSuppliedSessionId } from '@qwen-code/serve/support/config/session-id.js';
import type { BridgeSessionExecutionSnapshot } from '@qwen-code/acp-bridge/bridgeTypes';
import type { SendBridgeError } from '../server/error-response.js';
import { readRuntimeWorktreeRootForRoute } from '../server/worktree-root.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { applyReadHeaders } from './workspace-file-read.js';

const execFileAsync = promisify(execFile);
const ROUTE_LABEL = 'GET /workspaces/:workspace/git/conflict-preflight';

async function gitRevParseRealpath(
  runtime: WorkspaceRuntime,
  cwd: string,
  flag: '--show-toplevel' | '--git-common-dir' | '--absolute-git-dir',
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', ...NO_EXEC_CONFIG, 'rev-parse', flag],
      {
        cwd,
        encoding: 'utf8',
        timeout: 15_000,
        env: gitEnv(runtime.env?.effectiveEnv),
        windowsHide: true,
      },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const resolved =
      flag === '--absolute-git-dir' ? trimmed : path.resolve(cwd, trimmed);
    return await fsPromises.realpath(resolved).catch(() => null);
  } catch {
    return null;
  }
}

async function verifyOwnedManagedWorktree(
  canonicalWorkspace: string,
  runtime: WorkspaceRuntime,
  sessionId: string,
  candidateWorktreeReal: string,
): Promise<boolean> {
  let parsedWorktreeRoot;
  try {
    parsedWorktreeRoot = readRuntimeWorktreeRootForRoute(runtime);
  } catch {
    return false;
  }
  const repoTop = await gitRevParseRealpath(
    runtime,
    canonicalWorkspace,
    '--show-toplevel',
  );
  if (repoTop === null) return false;

  const allowedManagedRoots: string[] = [];
  const candidateRoots = [
    {
      root: repoTop,
      managed: path.join(repoTop, ...parsedWorktreeRoot.segments),
    },
    ...(canonicalWorkspace !== repoTop
      ? [
          {
            root: canonicalWorkspace,
            managed: path.join(
              canonicalWorkspace,
              ...parsedWorktreeRoot.segments,
            ),
          },
        ]
      : []),
  ];
  for (const { root, managed } of candidateRoots) {
    const contained = await assertWorktreeRootContainment(
      root,
      managed,
      parsedWorktreeRoot,
      path.join(root, '.git'),
    ).then(
      () => true,
      () => false,
    );
    if (contained) {
      const canonicalManaged = await fsPromises
        .realpath(managed)
        .catch(() => path.resolve(managed));
      allowedManagedRoots.push(canonicalManaged);
    }
  }
  const parentDir = path.dirname(candidateWorktreeReal);
  if (!allowedManagedRoots.includes(parentDir)) {
    return false;
  }

  const [workspaceCommonDir, candidateCommonDir, candidateGitDir] =
    await Promise.all([
      gitRevParseRealpath(runtime, canonicalWorkspace, '--git-common-dir'),
      gitRevParseRealpath(runtime, candidateWorktreeReal, '--git-common-dir'),
      gitRevParseRealpath(runtime, candidateWorktreeReal, '--absolute-git-dir'),
    ]);
  if (
    workspaceCommonDir === null ||
    candidateCommonDir === null ||
    candidateGitDir === null ||
    candidateCommonDir !== workspaceCommonDir
  ) {
    return false;
  }

  const markerOwner = await readWorktreeSessionMarker(candidateWorktreeReal);
  if (markerOwner !== sessionId) {
    return false;
  }

  const metadataRoot = await fsPromises
    .realpath(path.join(workspaceCommonDir, 'worktrees'))
    .catch(() => null);
  if (metadataRoot === null || path.dirname(candidateGitDir) !== metadataRoot) {
    return false;
  }
  const backpointer = await readFirstLineNoFollow(
    path.join(candidateGitDir, 'gitdir'),
  );
  if (!backpointer?.trim()) return false;
  const [actualGitFile, expectedGitFile] = await Promise.all([
    fsPromises
      .realpath(path.resolve(candidateGitDir, backpointer.trim()))
      .catch(() => null),
    fsPromises
      .realpath(path.join(candidateWorktreeReal, '.git'))
      .catch(() => null),
  ]);
  return (
    actualGitFile !== null &&
    expectedGitFile !== null &&
    actualGitFile === expectedGitFile
  );
}

async function resolveSessionConflictPreflightCwd(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<{ ok: true; cwd: string } | { ok: false }> {
  const canonicalWorkspace = await fsPromises
    .realpath(runtime.workspaceCwd)
    .catch(() => null);
  if (canonicalWorkspace === null) {
    return { ok: false };
  }

  let snapshot: BridgeSessionExecutionSnapshot | undefined;
  try {
    snapshot = runtime.bridge.getSessionExecutionSnapshot(sessionId);
  } catch {
    snapshot = undefined;
  }
  if (snapshot) {
    const snapshotWorkspace = await fsPromises
      .realpath(snapshot.workspaceCwd)
      .catch(() => null);
    if (snapshotWorkspace !== canonicalWorkspace) {
      return { ok: false };
    }
  }

  const service = createWorkspaceRuntimeSessionService(runtime);
  const location = snapshot
    ? 'active'
    : await service.getSessionLocation(sessionId);
  if (location === 'conflict' || location === 'archived') return { ok: false };
  const sidecarPath = service.getWorktreeSessionPath(sessionId);
  const sidecarResult = await readWorktreeSessionStrict(sidecarPath);
  if (sidecarResult.state === 'invalid') {
    return { ok: false };
  }

  if (sidecarResult.state === 'valid') {
    const sidecar = sidecarResult.session;
    if (sidecar.supersededBy || sidecar.worktreeRemoved) {
      return { ok: false };
    }
    if (sidecar.workspaceCwd !== undefined) {
      const sidecarWorkspace = await fsPromises
        .realpath(sidecar.workspaceCwd)
        .catch(() => null);
      if (sidecarWorkspace !== canonicalWorkspace) {
        return { ok: false };
      }
    }
    const sidecarWorktreeReal = await fsPromises
      .realpath(sidecar.worktreePath)
      .catch(() => null);
    if (sidecarWorktreeReal === null) {
      return { ok: false };
    }
    if (snapshot?.worktree) {
      const snapshotWorktreeReal = await fsPromises
        .realpath(snapshot.worktree.path)
        .catch(() => null);
      if (snapshotWorktreeReal !== sidecarWorktreeReal) {
        return { ok: false };
      }
    }
    const owned = await verifyOwnedManagedWorktree(
      canonicalWorkspace,
      runtime,
      sessionId,
      sidecarWorktreeReal,
    );
    return owned ? { ok: true, cwd: sidecarWorktreeReal } : { ok: false };
  }

  // Missing sidecar: if the live snapshot claims a worktree without a valid
  // sidecar, fail closed instead of falling back to the primary workspace tree.
  if (snapshot?.worktree || !location) {
    return { ok: false };
  }

  return { ok: true, cwd: canonicalWorkspace };
}

export function registerWorkspaceQualifiedGitConflictPreflightRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    preflight?: typeof preflightMergeConflicts;
  },
): void {
  const runPreflight = deps.preflight ?? preflightMergeConflicts;

  app.get('/workspaces/:workspace/git/conflict-preflight', async (req, res) => {
    applyReadHeaders(res);
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;

    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      if (!res.destroyed && !sendGenerationClosedError(res, err)) {
        deps.sendBridgeError(res, err, { route: ROUTE_LABEL });
      }
      return;
    }

    const rawBaseRef = req.query['baseRef'];
    let baseRef: string | undefined;
    if (rawBaseRef !== undefined) {
      if (typeof rawBaseRef !== 'string' || !isSafeGitBaseRef(rawBaseRef)) {
        res.status(400).json({
          error: 'Invalid baseRef parameter',
          code: 'invalid_base_ref',
        });
        return;
      }
      baseRef = rawBaseRef;
    }

    const rawSessionId = req.query['sessionId'];
    let targetCwd = runtime.workspaceCwd;
    if (rawSessionId !== undefined) {
      const parsed = parseCallerSuppliedSessionId(rawSessionId);
      if (parsed.kind !== 'valid') {
        res.status(400).json({
          error: 'Invalid sessionId parameter',
          code: 'invalid_session_id',
        });
        return;
      }
      try {
        const resolved = await resolveSessionConflictPreflightCwd(
          runtime,
          parsed.sessionId,
        );
        runtime.generationGuard?.assertOpen();
        if (!resolved.ok) {
          res.status(400).json({
            error: 'Session worktree is invalid or outside the workspace',
            code: 'invalid_session_worktree',
          });
          return;
        }
        targetCwd = resolved.cwd;
      } catch (err) {
        if (!res.destroyed && !sendGenerationClosedError(res, err)) {
          deps.sendBridgeError(res, err, { route: ROUTE_LABEL });
        }
        return;
      }
    }

    if (res.destroyed || res.writableEnded) return;
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', onClose);
    try {
      runtime.generationGuard?.assertOpen();
      const result = await runPreflight(targetCwd, {
        ...(baseRef !== undefined ? { baseRef } : {}),
        signal: abort.signal,
        env: runtime.env?.effectiveEnv,
      });
      runtime.generationGuard?.assertOpen();
      if (!res.destroyed) {
        res.status(200).json({ v: 1, ...result });
      }
    } catch (err) {
      if (!res.destroyed && !sendGenerationClosedError(res, err)) {
        deps.sendBridgeError(res, err, { route: ROUTE_LABEL });
      }
    } finally {
      res.off('close', onClose);
    }
  });
}
