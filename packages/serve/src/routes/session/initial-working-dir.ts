/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AcpSessionBridge,
  BridgeSpawnRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  MAX_WORKSPACE_PATH_LENGTH,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import { readHeadCommitFast } from '@qwen-code/qwen-code-core/utils/git-head-fast.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import type { DaemonLogger } from '../../daemon-logger.js';
import type { PrimedTranscriptTailUuid } from '../../prompt-terminal-ledger.js';
import {
  acpMethodNotFoundPayload,
  errorMessage,
  isAcpMethodNotFoundError,
} from '../../server/acp-method-not-found.js';
import {
  getWorktreeInitialCwdRejectionKind,
  sendWorktreeInitialCwdRejectionResponse,
  type WorktreeLogTarget,
} from '../worktree-initial-cwd.js';

interface ResponseLike {
  status(code: number): { json(body: unknown): void };
}

export interface ResolvedInitialWorkingDir {
  readonly canonicalPath: string;
  readonly canonicalWorkspaceCwd: string;
  readonly differsFromWorkspace: boolean;
}

function parseSingleWorkingDirField(
  field: 'workingDir' | 'initialCwd',
  raw: unknown,
  res: ResponseLike,
): string | null {
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.includes('\0') ||
    raw.length > MAX_WORKSPACE_PATH_LENGTH
  ) {
    res.status(400).json({
      code: 'invalid_working_dir',
      error: `\`${field}\` must be a non-empty path up to ${MAX_WORKSPACE_PATH_LENGTH} characters`,
    });
    return null;
  }
  const translated = translateAndCheckAbsoluteWorkspacePath(raw);
  if (!translated) {
    res.status(400).json({
      code: 'invalid_working_dir',
      error: `\`${field}\` must be an absolute path`,
    });
    return null;
  }
  return path.resolve(translated);
}

/**
 * Parses and validates optional `workingDir` / `initialCwd` fields on
 * `POST /session`. Returns `undefined` when omitted, `null` after sending an
 * HTTP error response, or the validated canonical directory contained within
 * `workspaceCwd`.
 */
export function parseInitialWorkingDir(
  body: Record<string, unknown>,
  workspaceCwd: string,
  runtime: { routeFileSystemFactory: { sshWorkspace?: unknown } },
  res: ResponseLike,
): ResolvedInitialWorkingDir | undefined | null {
  const isSshWorkspace = Boolean(runtime.routeFileSystemFactory.sshWorkspace);
  const rawWorkingDir = body['workingDir'];
  const rawInitialCwd = body['initialCwd'];
  if (rawWorkingDir === undefined && rawInitialCwd === undefined) {
    return undefined;
  }

  let parsedWorkingDir: string | undefined;
  if (rawWorkingDir !== undefined) {
    const parsed = parseSingleWorkingDirField('workingDir', rawWorkingDir, res);
    if (parsed === null) return null;
    parsedWorkingDir = parsed;
  }
  let parsedInitialCwd: string | undefined;
  if (rawInitialCwd !== undefined) {
    const parsed = parseSingleWorkingDirField('initialCwd', rawInitialCwd, res);
    if (parsed === null) return null;
    parsedInitialCwd = parsed;
  }
  if (
    parsedWorkingDir !== undefined &&
    parsedInitialCwd !== undefined &&
    parsedWorkingDir !== parsedInitialCwd
  ) {
    res.status(400).json({
      code: 'invalid_working_dir',
      error: '`workingDir` and `initialCwd` must match when both are provided',
    });
    return null;
  }

  if (body['worktree'] !== undefined && body['worktree'] !== null) {
    res.status(400).json({
      code: 'working_dir_and_worktree_conflict',
      error:
        '`workingDir` / `initialCwd` and `worktree` are mutually exclusive',
    });
    return null;
  }
  if (isSshWorkspace) {
    res.status(501).json({
      code: 'ssh_workspace_operation_unsupported',
      error:
        'Custom initial working directories are not supported for SSH workspaces.',
    });
    return null;
  }

  const resolved = (parsedWorkingDir ?? parsedInitialCwd)!;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    res.status(400).json({
      code: 'directory_not_found',
      error: `Directory not found: ${resolved}`,
      path: resolved,
    });
    return null;
  }
  if (!stat.isDirectory()) {
    res.status(400).json({
      code: 'directory_not_found',
      error: `Not a directory: ${resolved}`,
      path: resolved,
    });
    return null;
  }

  let canonicalPath: string;
  try {
    canonicalPath = fs.realpathSync.native(resolved);
  } catch {
    res.status(400).json({
      code: 'directory_not_found',
      error: `Directory not found: ${resolved}`,
      path: resolved,
    });
    return null;
  }
  let canonicalWorkspaceCwd: string;
  try {
    canonicalWorkspaceCwd = fs.realpathSync.native(workspaceCwd);
  } catch {
    canonicalWorkspaceCwd = path.resolve(workspaceCwd);
  }
  if (!isWithinRoot(canonicalPath, canonicalWorkspaceCwd)) {
    res.status(403).json({
      code: 'containment_violation',
      error: `Directory is outside workspace root: ${canonicalPath}`,
      path: canonicalPath,
    });
    return null;
  }

  return {
    canonicalPath,
    canonicalWorkspaceCwd,
    differsFromWorkspace: canonicalPath !== canonicalWorkspaceCwd,
  };
}

export function buildSpawnFields(
  initialWorkingDir: ResolvedInitialWorkingDir | undefined,
  plainBaseCommit: string | null | undefined,
): Pick<BridgeSpawnRequest, 'initialCwd' | 'baseCommit'> {
  return {
    ...(initialWorkingDir
      ? {
          initialCwd: {
            path: initialWorkingDir.canonicalPath,
            allowedRoots: [initialWorkingDir.canonicalWorkspaceCwd],
          },
        }
      : {}),
    ...(plainBaseCommit !== undefined ? { baseCommit: plainBaseCommit } : {}),
  };
}

export function notifyFirstTurnSettled(
  settled: Promise<unknown>,
  callback: (() => void) | undefined,
): void {
  if (callback) {
    void settled.then(callback, callback);
  }
}

export async function resolvePlainBaseCommit(
  workspaceCwd: string,
  fallbackGetHeadCommit: (cwd: string) => Promise<string | undefined>,
): Promise<string | null> {
  const fast = readHeadCommitFast(workspaceCwd);
  if (fast.resolved) return fast.commit ?? null;
  return (
    (await fallbackGetHeadCommit(workspaceCwd).catch(() => undefined)) ?? null
  );
}

export function resolvePromptPrimedTailUuid(
  bridge: Pick<AcpSessionBridge, 'isFreshZeroTurnSession'>,
  sessionId: string,
  skipPrefetch: boolean,
  prefetch: (
    bridge: object,
    sessionId: string,
  ) => Promise<PrimedTranscriptTailUuid | undefined>,
): Promise<PrimedTranscriptTailUuid | undefined> {
  if (skipPrefetch) return Promise.resolve(undefined);
  if (bridge.isFreshZeroTurnSession?.(sessionId) === true) {
    return Promise.resolve({ value: undefined });
  }
  return prefetch(bridge, sessionId);
}

export function sendInitialWorkingDirRejectionResponse(
  res: ResponseLike,
  err: unknown,
  daemonLog: DaemonLogger | undefined,
): boolean {
  const errorKind = getWorktreeInitialCwdRejectionKind(err);
  if (!errorKind) return false;
  const rawMessage =
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : undefined;
  const message =
    err instanceof Error ? err.message : (rawMessage ?? String(err));
  const offendingPath =
    typeof err === 'object' && err !== null
      ? (err as { data?: { path?: string } }).data?.path
      : undefined;
  daemonLog?.warn('session initial workingDir rejected during spawn', {
    errorKind,
    error: message,
  });
  if (errorKind === 'directory_not_found') {
    res.status(400).json({
      error: message,
      code: 'directory_not_found',
      ...(offendingPath !== undefined ? { path: offendingPath } : {}),
    });
    return true;
  }
  if (errorKind === 'restrictive_sandbox') {
    res.status(403).json({ error: message, code: 'restrictive_sandbox' });
    return true;
  }
  res.status(403).json({
    error: message,
    code: errorKind,
    ...(offendingPath !== undefined ? { path: offendingPath } : {}),
  });
  return true;
}

export function handleSpawnInitialCwdRejection(
  res: ResponseLike,
  err: unknown,
  worktreeMeta: Pick<WorktreeLogTarget, 'slug'> | undefined,
  initialWorkingDir: ResolvedInitialWorkingDir | undefined,
  daemonLog: DaemonLogger | undefined,
): boolean {
  if (worktreeMeta) {
    return sendWorktreeInitialCwdRejectionResponse(
      res,
      worktreeMeta,
      err,
      daemonLog,
    );
  }
  if (initialWorkingDir) {
    return sendInitialWorkingDirRejectionResponse(res, err, daemonLog);
  }
  return false;
}

/**
 * Ensures a spawned non-worktree session with a subdirectory `workingDir` /
 * `initialCwd` actually landed in `canonicalPath`, falling back to
 * `changeSessionCwd` for older ACP children or test stubs that ignore
 * `initialCwd` during `session/new`.
 */
export async function finalizeAfterSpawn(
  bridge: Pick<AcpSessionBridge, 'changeSessionCwd'>,
  session: { sessionId: string; currentCwd?: string },
  initialWorkingDir: ResolvedInitialWorkingDir | undefined,
  rollbackOnFailure: () => Promise<void>,
  res: ResponseLike,
  daemonLog: DaemonLogger | undefined,
): Promise<boolean> {
  if (!initialWorkingDir) return true;
  const effectiveCwd =
    session.currentCwd ??
    (initialWorkingDir.differsFromWorkspace
      ? undefined
      : initialWorkingDir.canonicalWorkspaceCwd);
  if (effectiveCwd === initialWorkingDir.canonicalPath) return true;
  try {
    const changed = await bridge.changeSessionCwd(session.sessionId, {
      path: initialWorkingDir.canonicalPath,
      allowedRoots: [initialWorkingDir.canonicalWorkspaceCwd],
    });
    if (changed.newCwd !== initialWorkingDir.canonicalPath) {
      throw new Error(
        'Working directory relocation returned an unexpected path',
      );
    }
    session.currentCwd = changed.newCwd;
    return true;
  } catch (cdErr) {
    daemonLog?.warn('initial workingDir cd failed, rolling back', {
      sessionId: session.sessionId,
      error: errorMessage(cdErr),
    });
    await rollbackOnFailure().catch(() => {});
    if (isAcpMethodNotFoundError(cdErr)) {
      res.status(501).json(acpMethodNotFoundPayload(cdErr));
      return false;
    }
    if (!sendInitialWorkingDirRejectionResponse(res, cdErr, daemonLog)) {
      res.status(500).json({
        error: 'Failed to relocate session into working directory',
        code: 'working_dir_relocate_failed',
      });
    }
    return false;
  }
}
