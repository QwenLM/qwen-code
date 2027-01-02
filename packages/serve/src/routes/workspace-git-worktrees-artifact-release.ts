/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Application, RequestHandler } from 'express';
import { isDisposableIgnoredEntry } from '@qwen-code/qwen-code-core/services/worktree-disposable-paths.js';
import { probeExistingGitIndexLock } from '@qwen-code/qwen-code-core/services/git-index-lock.js';
import { worktreeHasPendingGitOperation } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import {
  type GitWorktreeEntry,
  listGitWorktrees,
  realpathOnDiskOrSelfAsync,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { runGitCapture } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import { applyReadHeaders } from './workspace-file-read.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
  verifiedWorktreeGitDir,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { sendGitError } from './workspace-git-branches.js';
import {
  resolveWorktreesOwnership,
  type WorktreeOwnershipInfo,
} from './workspace-git-worktrees-ownership.js';
import { isWorktreeArtifactReleaseSupported } from '../worktree-artifact-release-platform.js';

const PLAN_TTL_MS = 5 * 60 * 1000;
const MAX_RELEASE_ENTRIES = 10_000;
const MAX_RELEASE_PLANS = 64;
const PREVIEW_PATH =
  '/workspaces/:workspace/git/worktrees/artifacts/release/preview';
const EXECUTE_PATH = '/workspaces/:workspace/git/worktrees/artifacts/release';

type SkipReason =
  | 'missing'
  | 'tracked'
  | 'not_ignored'
  | 'symlink'
  | 'non_disposable'
  | 'cross_mount'
  | 'unknown';

interface SkippedPath {
  path: string;
  reason: SkipReason;
}

interface FileFingerprint {
  path: string;
  kind: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  mode: number;
  dev: number;
  ino: number;
}

interface Candidate {
  absolutePath: string;
  relativePath: string;
  beforeBytes: number;
  fingerprint: string;
  root: FileFingerprint;
  files: FileFingerprint[];
  directories: FileFingerprint[];
}

interface TargetIdentity {
  realPath: string;
  commonDir: string;
  gitDir: string;
  head: string;
  branch: string | null;
  detached: boolean;
}

interface Inspection {
  identity: TargetIdentity;
  candidates: Candidate[];
  skipped: SkippedPath[];
}

interface BlockedInspection {
  code: string;
  error: string;
  identity?: TargetIdentity;
  candidates?: Candidate[];
  skipped?: SkippedPath[];
}

interface ReleasePlan {
  planId: string;
  runtime: WorkspaceRuntime;
  generationId: string | undefined;
  expiresAtMs: number;
  path: string;
  identity: TargetIdentity;
  candidates: Candidate[];
  skipped: SkippedPath[];
  executed: boolean;
}

interface ReleaseWire {
  v: 1;
  planId: string;
  path: string;
  blocked: boolean;
  paths: string[];
  skipped: SkippedPath[];
  beforeBytes: number;
  afterBytes: number;
  releasableBytes: number;
  releasedBytes: number;
  expiresAtMs?: number;
  blockReason?: string;
  error?: string;
}

interface ProcessProbe {
  kind: 'none' | 'present' | 'unknown';
  pid?: string;
}

interface InventoryResult {
  candidate?: Candidate;
  skipped?: SkippedPath;
  blocked?: BlockedInspection;
}

function staysInside(relative: string): boolean {
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || staysInside(relative);
}

function relativePath(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  return staysInside(relative) && relative !== '' ? relative : undefined;
}

function hashFingerprint(entries: readonly FileFingerprint[]): string {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function isExpired(plan: ReleasePlan): boolean {
  return plan.expiresAtMs <= Date.now();
}

function responseForPlan(
  plan: Pick<ReleasePlan, 'planId' | 'path' | 'candidates' | 'skipped'>,
  values: Pick<
    ReleaseWire,
    'blocked' | 'beforeBytes' | 'afterBytes' | 'releasedBytes'
  > &
    Partial<Pick<ReleaseWire, 'blockReason' | 'error' | 'expiresAtMs'>>,
): ReleaseWire {
  const beforeBytes = values.beforeBytes;
  return {
    v: 1,
    planId: plan.planId,
    path: plan.path,
    blocked: values.blocked,
    paths: plan.candidates.map((candidate) => candidate.relativePath),
    skipped: plan.skipped,
    beforeBytes,
    afterBytes: values.afterBytes,
    releasableBytes: beforeBytes,
    releasedBytes: values.releasedBytes,
    ...(values.expiresAtMs !== undefined
      ? { expiresAtMs: values.expiresAtMs }
      : {}),
    ...(values.blockReason ? { blockReason: values.blockReason } : {}),
    ...(values.error ? { error: values.error } : {}),
  };
}

function responseForBlocked(
  pathValue: string,
  planId: string,
  blocked: BlockedInspection,
): ReleaseWire {
  const candidates = blocked.candidates ?? [];
  const beforeBytes = candidates.reduce(
    (total, candidate) => total + candidate.beforeBytes,
    0,
  );
  return {
    v: 1,
    planId,
    path: pathValue,
    blocked: true,
    paths: candidates.map((candidate) => candidate.relativePath),
    skipped: blocked.skipped ?? [],
    beforeBytes,
    afterBytes: beforeBytes,
    releasableBytes: beforeBytes,
    releasedBytes: 0,
    blockReason: blocked.code,
    error: blocked.error,
  };
}

async function lstatOrUndefined(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function isIgnored(
  cwd: string,
  relative: string,
  env: Readonly<NodeJS.ProcessEnv> | undefined,
): Promise<boolean | 'unknown'> {
  try {
    await runGitCapture(
      cwd,
      [
        ...NO_EXEC_CONFIG,
        'check-ignore',
        '--quiet',
        '--no-index',
        '--',
        relative,
      ],
      env,
    );
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? false : 'unknown';
  }
}

async function hasTrackedEntries(
  cwd: string,
  relative: string,
  env: Readonly<NodeJS.ProcessEnv> | undefined,
): Promise<boolean | 'unknown'> {
  try {
    const { stdout, stderr } = await runGitCapture(
      cwd,
      [...NO_EXEC_CONFIG, 'ls-files', '-z', '--', relative],
      env,
    );
    if (stderr.length > 0) return 'unknown';
    return stdout.length > 0;
  } catch {
    return 'unknown';
  }
}

async function mountPointsUnder(root: string): Promise<string[] | undefined> {
  if (!isWorktreeArtifactReleaseSupported()) return undefined;
  try {
    const mounts = await fs.readFile('/proc/self/mountinfo', 'utf8');
    return mounts
      .split('\n')
      .map((line) => line.split(' ')[4])
      .filter((mount): mount is string => Boolean(mount))
      .map((mount) =>
        mount.replace(/\\([0-7]{3})/g, (_, code: string) =>
          String.fromCharCode(parseInt(code, 8)),
        ),
      )
      .filter((mount) => contains(root, mount) && mount !== root);
  } catch {
    return undefined;
  }
}

async function scanCandidate(
  worktreePath: string,
  candidatePath: string,
  relativeCandidate: string,
  env: Readonly<NodeJS.ProcessEnv> | undefined,
  worktreeDev: number,
  mountPoints: readonly string[] | undefined,
): Promise<InventoryResult> {
  const marker = await lstatOrUndefined(candidatePath);
  if (!marker)
    return { skipped: { path: relativeCandidate, reason: 'missing' } };
  if (marker.isSymbolicLink()) {
    return {
      blocked: {
        code: 'artifact_symlink',
        error: 'The build output is a symbolic link',
      },
    };
  }
  if (!marker.isDirectory()) {
    return {
      skipped: { path: relativeCandidate, reason: 'non_disposable' },
    };
  }
  if (
    marker.dev !== worktreeDev ||
    mountPoints === undefined ||
    mountPoints.some(
      (mount) =>
        contains(candidatePath, mount) || contains(mount, candidatePath),
    )
  ) {
    return {
      blocked: {
        code: 'artifact_cross_mount',
        error: 'The build output crosses a filesystem mount',
      },
    };
  }
  if (!isDisposableIgnoredEntry(`${relativeCandidate}/`)) {
    return {
      skipped: { path: relativeCandidate, reason: 'non_disposable' },
    };
  }
  // The worktree index cannot tell us what a nested checkout tracks.
  let parent = worktreePath;
  for (const segment of relativeCandidate.split(path.sep).slice(0, -1)) {
    parent = path.join(parent, segment);
    if (await lstatOrUndefined(path.join(parent, '.git'))) {
      return { skipped: { path: relativeCandidate, reason: 'non_disposable' } };
    }
  }
  const ignored = await isIgnored(worktreePath, relativeCandidate, env);
  if (ignored === 'unknown') {
    return {
      blocked: {
        code: 'git_ignore_status_unknown',
        error: 'Whether the build output is ignored could not be checked',
      },
    };
  }
  if (!ignored) {
    return { skipped: { path: relativeCandidate, reason: 'not_ignored' } };
  }
  const tracked = await hasTrackedEntries(worktreePath, relativeCandidate, env);
  if (tracked === 'unknown') {
    return {
      blocked: {
        code: 'git_tracked_status_unknown',
        error: 'Whether the build output is tracked could not be checked',
      },
    };
  }
  if (tracked) {
    return { skipped: { path: relativeCandidate, reason: 'tracked' } };
  }

  const files: FileFingerprint[] = [];
  const directories: FileFingerprint[] = [];
  let beforeBytes = 0;
  const device = marker.dev;
  let visited = 0;
  const visit = async (
    directory: string,
  ): Promise<BlockedInspection | null> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_RELEASE_ENTRIES) {
        return {
          code: 'artifact_inventory_too_large',
          error: 'The build output contains too many entries to release safely',
        };
      }
      const absolute = path.join(directory, entry.name);
      const stat = await fs.lstat(absolute);
      const relative = relativePath(worktreePath, absolute);
      if (!relative) {
        return {
          code: 'artifact_path_outside_worktree',
          error: 'The build output escaped the selected worktree',
        };
      }
      if (stat.dev !== device) {
        return {
          code: 'artifact_cross_mount',
          error: 'The build output crosses a filesystem mount',
        };
      }
      if (stat.isSymbolicLink()) {
        return {
          code: 'artifact_symlink',
          error: 'The build output contains a symbolic link',
        };
      }
      if (entry.name === 'node_modules' || entry.name === '.git') {
        return {
          code: 'artifact_non_disposable',
          error: 'The build output contains a protected entry',
        };
      }
      const fingerprint: FileFingerprint = {
        path: relative,
        kind: stat.isDirectory() ? 'directory' : 'file',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mode: stat.mode,
        dev: stat.dev,
        ino: stat.ino,
      };
      if (stat.isDirectory()) {
        directories.push(fingerprint);
        const blocked = await visit(absolute);
        if (blocked) return blocked;
      } else if (stat.isFile()) {
        files.push(fingerprint);
        beforeBytes += stat.size;
      } else {
        return {
          code: 'artifact_non_disposable',
          error: 'The build output contains a non-regular entry',
        };
      }
    }
    return null;
  };

  const blocked = await visit(candidatePath);
  if (blocked) return { blocked };
  const allEntries = [...directories, ...files].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const root: FileFingerprint = {
    path: relativeCandidate,
    kind: 'directory',
    size: marker.size,
    mtimeMs: marker.mtimeMs,
    mode: marker.mode,
    dev: marker.dev,
    ino: marker.ino,
  };
  return {
    candidate: {
      absolutePath: candidatePath,
      relativePath: relativeCandidate,
      beforeBytes,
      fingerprint: hashFingerprint([root, ...allEntries]),
      root,
      files,
      directories,
    },
  };
}

async function candidatePaths(worktreePath: string): Promise<string[]> {
  const paths = [path.join(worktreePath, 'dist')];
  const packages = await lstatOrUndefined(path.join(worktreePath, 'packages'));
  if (packages?.isDirectory() && !packages.isSymbolicLink()) {
    for (const entry of await fs.readdir(path.join(worktreePath, 'packages'), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      paths.push(path.join(worktreePath, 'packages', entry.name, 'dist'));
    }
  }
  return paths;
}

async function probeOwnerProcess(worktreePath: string): Promise<ProcessProbe> {
  if (!isWorktreeArtifactReleaseSupported()) return { kind: 'unknown' };
  let entries;
  try {
    entries = await fs.readdir('/proc', { withFileTypes: true });
  } catch {
    return { kind: 'unknown' };
  }
  const target = await realpathOnDiskOrSelfAsync(worktreePath);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    let cwd: string;
    try {
      cwd = await fs.readlink(`/proc/${entry.name}/cwd`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === 'ENOENT' ||
        code === 'ESRCH' ||
        code === 'EACCES' ||
        code === 'EPERM'
      )
        continue;
      return { kind: 'unknown' };
    }
    let realCwd: string;
    try {
      realCwd = await realpathOnDiskOrSelfAsync(cwd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === 'ENOENT' ||
        code === 'ESRCH' ||
        code === 'EACCES' ||
        code === 'EPERM'
      )
        continue;
      return { kind: 'unknown' };
    }
    if (contains(target, realCwd)) return { kind: 'present', pid: entry.name };
  }
  return { kind: 'none' };
}

interface InspectionOptions {
  phase: 'preview' | 'execute';
  runtime: WorkspaceRuntime;
  registry: WorkspaceRegistry;
  requestedPath: string;
  countLiveSessionsIn: (
    registry: WorkspaceRegistry,
    worktreePath: string,
  ) => Promise<{ sessions: number; unknown: number }>;
}

async function checkWorktreeUse(
  options: InspectionOptions,
  entries: readonly GitWorktreeEntry[],
): Promise<BlockedInspection | null> {
  const {
    runtime,
    registry,
    requestedPath: realPath,
    countLiveSessionsIn,
  } = options;
  const ownership = await resolveWorktreesOwnership({
    entries,
    currentRuntime: runtime,
    workspaceRegistry: registry,
  });
  const ownershipInfo: WorktreeOwnershipInfo | undefined =
    ownership.get(realPath);
  if (!ownershipInfo) {
    return {
      code: 'worktree_ownership_unknown',
      error: 'Worktree ownership could not be checked',
    };
  }
  if (ownershipInfo.isWorkspace) {
    return {
      code: 'worktree_is_workspace',
      error: 'A registered workspace lives in this worktree',
    };
  }
  if (ownershipInfo.ownerWorkspaceCwd !== undefined) {
    const [currentWorkspacePath, ownerWorkspacePath] = await Promise.all([
      realpathOnDiskOrSelfAsync(runtime.workspaceCwd),
      realpathOnDiskOrSelfAsync(ownershipInfo.ownerWorkspaceCwd),
    ]);
    if (currentWorkspacePath !== ownerWorkspacePath) {
      return {
        code: 'worktree_owned_by_workspace',
        error: 'The worktree is owned by another workspace',
      };
    }
  }
  for (const registered of registry.listAllEntries()) {
    const registeredPath = await realpathOnDiskOrSelfAsync(
      registered.workspaceCwd,
    );
    if (contains(realPath, registeredPath)) {
      return {
        code: 'worktree_is_workspace',
        error: 'A registered workspace lives in this worktree',
      };
    }
  }
  if (ownershipInfo.sessionSummary.activeCount > 0) {
    return {
      code: 'worktree_session_active',
      error: 'An active session uses this worktree',
    };
  }
  const liveSessions = await countLiveSessionsIn(registry, realPath);
  if (liveSessions.sessions > 0 || liveSessions.unknown > 0) {
    return {
      code: 'worktree_in_use',
      error:
        liveSessions.unknown > 0
          ? 'Could not tell whether a running session is in this worktree'
          : 'A session is still running in this worktree',
    };
  }
  const processProbe = await probeOwnerProcess(realPath);
  if (processProbe.kind !== 'none') {
    return {
      code:
        processProbe.kind === 'present'
          ? 'worktree_process_running'
          : 'worktree_process_unknown',
      error:
        processProbe.kind === 'present'
          ? `Process ${processProbe.pid} has this worktree as its cwd`
          : 'Whether a process owns this worktree could not be checked',
    };
  }
  return null;
}

async function inspectTarget(
  options: InspectionOptions,
): Promise<Inspection | BlockedInspection> {
  const { runtime, requestedPath } = options;
  const entries = await listGitWorktrees(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  const entry = entries.find((item) => item.path === requestedPath);
  if (!entry) {
    return {
      code: 'worktree_not_found',
      error: 'No worktree of this repository has that path',
    };
  }
  if (entry.isMain || entry.bare) {
    return {
      code: 'worktree_is_main',
      error: 'The main worktree cannot release artifacts',
    };
  }
  if (entry.prunable !== undefined) {
    return {
      code: 'worktree_prunable',
      error: 'A prunable worktree cannot release artifacts',
    };
  }
  if (!isWorktreeArtifactReleaseSupported()) {
    return {
      code: 'worktree_process_unknown',
      error: 'Whether a process owns this worktree could not be checked',
    };
  }
  const marker = await lstatOrUndefined(entry.path);
  if (!marker || !marker.isDirectory() || marker.isSymbolicLink()) {
    return {
      code: 'worktree_path_unknown',
      error: 'The worktree path is unavailable or is a symbolic link',
    };
  }
  const realPath = await realpathOnDiskOrSelfAsync(entry.path);
  if (realPath !== entry.path) {
    return {
      code: 'worktree_path_alias',
      error: 'The worktree path is not its canonical path',
    };
  }

  const inUse = await checkWorktreeUse(options, entries);
  if (inUse) return inUse;
  if (entry.locked !== undefined) {
    return {
      code: 'worktree_locked',
      error: 'The worktree is locked',
    };
  }

  const gitDir = await verifiedWorktreeGitDir(
    runtime,
    runtime.workspaceCwd,
    realPath,
  );
  if (gitDir === null) {
    return {
      code: 'worktree_git_identity_unknown',
      error: 'The worktree Git identity could not be verified',
    };
  }
  const commonDir = path.dirname(path.dirname(gitDir));

  const indexLock = await probeExistingGitIndexLock(realPath, {
    knownGitDir: gitDir,
  });
  if (indexLock !== null) {
    return {
      code: 'worktree_git_locked',
      error: 'A Git index lock is present in this worktree',
    };
  }
  if (await worktreeHasPendingGitOperation(realPath)) {
    return {
      code: 'worktree_operation_in_progress',
      error: 'A Git operation is unfinished in this worktree',
    };
  }
  const status = await getGitWorkingTreeStatus(realPath, {
    countHiddenUntracked: true,
    env: runtime.env.effectiveEnv,
  });
  if (!status) {
    return {
      code: 'worktree_status_unknown',
      error: 'The working tree state could not be read',
    };
  }
  if (status.operation) {
    return {
      code: 'worktree_operation_in_progress',
      error: 'A Git operation is unfinished in this worktree',
    };
  }
  if (!status.hasHead) {
    return {
      code: 'worktree_head_missing',
      error: 'The worktree has no HEAD commit',
    };
  }
  const statusChanges =
    status.staged + status.unstaged + status.untracked + status.conflicted;
  if (statusChanges > 0) {
    return {
      code: 'worktree_dirty',
      error: 'The worktree has uncommitted changes',
    };
  }

  const identity: TargetIdentity = {
    realPath,
    commonDir,
    gitDir,
    head: entry.head,
    branch: entry.branch,
    detached: entry.detached,
  };
  const candidates: Candidate[] = [];
  const skipped: SkippedPath[] = [];
  const worktreeStat = await fs.stat(realPath);
  const mountPoints = await mountPointsUnder(realPath);
  for (const candidatePath of await candidatePaths(realPath)) {
    const relativeCandidate = path.relative(realPath, candidatePath);
    const result = await scanCandidate(
      realPath,
      candidatePath,
      relativeCandidate,
      runtime.env.effectiveEnv,
      worktreeStat.dev,
      mountPoints,
    );
    if (result.blocked)
      return { ...result.blocked, identity, candidates, skipped };
    if (result.candidate) candidates.push(result.candidate);
    if (result.skipped) skipped.push(result.skipped);
  }
  if (options.phase === 'execute' && candidates.length > 0) {
    const inUse = await checkWorktreeUse(options, entries);
    if (inUse) return inUse;
  }
  return { identity, candidates, skipped };
}

function isInspectionBlocked(
  value: Inspection | BlockedInspection,
): value is BlockedInspection {
  return 'code' in value;
}

function sameIdentity(a: TargetIdentity, b: TargetIdentity): boolean {
  return (
    a.realPath === b.realPath &&
    a.commonDir === b.commonDir &&
    a.gitDir === b.gitDir &&
    a.head === b.head &&
    a.branch === b.branch &&
    a.detached === b.detached
  );
}

function candidateMap(
  candidates: readonly Candidate[],
): Map<string, Candidate> {
  return new Map(
    candidates.map((candidate) => [candidate.relativePath, candidate]),
  );
}

async function removeCandidate(
  candidate: Candidate,
  runtime: WorkspaceRuntime,
): Promise<void> {
  const current = await lstatOrUndefined(candidate.absolutePath);
  if (
    !current ||
    current.isSymbolicLink() ||
    !current.isDirectory() ||
    current.size !== candidate.root.size ||
    current.mtimeMs !== candidate.root.mtimeMs ||
    current.mode !== candidate.root.mode ||
    current.dev !== candidate.root.dev ||
    current.ino !== candidate.root.ino
  ) {
    throw new Error('release plan stale');
  }
  const files = [...candidate.files].sort(
    (a, b) => b.path.length - a.path.length,
  );
  for (const file of files) {
    runtime.generationGuard?.assertOpen();
    const target = path.join(
      candidate.absolutePath,
      path.relative(candidate.relativePath, file.path),
    );
    const stat = await lstatOrUndefined(target);
    if (
      !stat ||
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size !== file.size ||
      stat.mtimeMs !== file.mtimeMs ||
      stat.dev !== file.dev ||
      stat.ino !== file.ino
    ) {
      throw new Error('release plan stale');
    }
    await fs.unlink(target);
  }
  const directories = [...candidate.directories].sort(
    (a, b) => b.path.length - a.path.length,
  );
  for (const directory of directories) {
    runtime.generationGuard?.assertOpen();
    const target = path.join(
      candidate.absolutePath,
      path.relative(candidate.relativePath, directory.path),
    );
    const stat = await lstatOrUndefined(target);
    if (
      !stat ||
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      stat.mode !== directory.mode ||
      stat.dev !== directory.dev ||
      stat.ino !== directory.ino
    ) {
      throw new Error('release plan stale');
    }
    await fs.rmdir(target);
  }
  runtime.generationGuard?.assertOpen();
  await fs.rmdir(candidate.absolutePath);
}

export function registerWorkspaceGitWorktreeArtifactReleaseRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutationMiddleware: RequestHandler;
    countLiveSessionsIn: (
      registry: WorkspaceRegistry,
      worktreePath: string,
    ) => Promise<{ sessions: number; unknown: number }>;
    withRepositoryTurn?: <T>(
      runtime: WorkspaceRuntime,
      work: () => Promise<T>,
    ) => Promise<T>;
  },
): void {
  const withRepositoryTurn =
    deps.withRepositoryTurn ??
    (<T>(_runtime: WorkspaceRuntime, work: () => Promise<T>) => work());
  const plans = new Map<string, ReleasePlan>();
  const forgetExpiredPlans = (): void => {
    const now = Date.now();
    for (const [id, plan] of plans) {
      if (plan.expiresAtMs <= now) plans.delete(id);
    }
  };
  const staleResponse = (
    res: Parameters<RequestHandler>[1],
    planId: string,
    pathValue: string,
    error: string,
  ) => {
    res.status(409).json({
      v: 1,
      planId,
      path: pathValue,
      blocked: true,
      paths: [],
      skipped: [],
      beforeBytes: 0,
      afterBytes: 0,
      releasableBytes: 0,
      releasedBytes: 0,
      blockReason: 'release_plan_stale',
      error,
    });
  };

  app.post(PREVIEW_PATH, async (req, res) => {
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const requestedPath = safeBody(req)['path'];
    if (typeof requestedPath !== 'string' || !requestedPath) {
      res.status(400).json({ code: 'invalid_path', error: 'path is required' });
      return;
    }
    const planId = randomUUID();
    try {
      runtime.generationGuard?.assertOpen();
      applyReadHeaders(res);
      forgetExpiredPlans();
      const result = await inspectTarget({
        phase: 'preview',
        runtime,
        registry: deps.workspaceRegistry,
        requestedPath,
        countLiveSessionsIn: deps.countLiveSessionsIn,
      });
      runtime.generationGuard?.assertOpen();
      if (isInspectionBlocked(result)) {
        res
          .status(result.code === 'worktree_not_found' ? 404 : 409)
          .json(responseForBlocked(requestedPath, planId, result));
        return;
      }
      const plan: ReleasePlan = {
        planId,
        runtime,
        generationId: runtime.generationGuard?.id,
        expiresAtMs: Date.now() + PLAN_TTL_MS,
        path: requestedPath,
        identity: result.identity,
        candidates: result.candidates,
        skipped: result.skipped,
        executed: false,
      };
      while (plans.size >= MAX_RELEASE_PLANS) {
        const oldest = plans.keys().next().value;
        if (oldest === undefined) break;
        plans.delete(oldest);
      }
      plans.set(planId, plan);
      res.status(200).json(
        responseForPlan(plan, {
          blocked: false,
          beforeBytes: result.candidates.reduce(
            (total, candidate) => total + candidate.beforeBytes,
            0,
          ),
          afterBytes: result.candidates.reduce(
            (total, candidate) => total + candidate.beforeBytes,
            0,
          ),
          releasedBytes: 0,
          expiresAtMs: plan.expiresAtMs,
        }),
      );
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return;
      await sendGitError(
        res,
        error,
        `POST ${PREVIEW_PATH}`,
        deps.sendBridgeError,
        runtime.workspaceCwd,
      );
    }
  });

  app.post(EXECUTE_PATH, deps.mutationMiddleware, async (req, res) => {
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const body = safeBody(req);
    const requestedPath = body['path'];
    const planId = body['planId'];
    if (typeof requestedPath !== 'string' || !requestedPath) {
      res.status(400).json({ code: 'invalid_path', error: 'path is required' });
      return;
    }
    if (typeof planId !== 'string' || !planId) {
      res
        .status(400)
        .json({ code: 'invalid_plan', error: 'planId is required' });
      return;
    }
    return withRepositoryTurn(runtime, async () => {
      try {
        runtime.generationGuard?.assertOpen();
        applyReadHeaders(res);
        forgetExpiredPlans();
        const plan = plans.get(planId);
        if (!plan || plan.path !== requestedPath || isExpired(plan)) {
          staleResponse(
            res,
            planId,
            requestedPath,
            'The release plan is missing or expired',
          );
          return;
        }
        if (
          plan.runtime !== runtime ||
          plan.generationId !== runtime.generationGuard?.id
        ) {
          staleResponse(
            res,
            planId,
            requestedPath,
            'The release plan belongs to another workspace generation',
          );
          return;
        }
        const result = await inspectTarget({
          phase: 'execute',
          runtime,
          registry: deps.workspaceRegistry,
          requestedPath,
          countLiveSessionsIn: deps.countLiveSessionsIn,
        });
        runtime.generationGuard?.assertOpen();
        if (isInspectionBlocked(result)) {
          res
            .status(409)
            .json(responseForBlocked(requestedPath, planId, result));
          return;
        }
        if (!sameIdentity(plan.identity, result.identity)) {
          staleResponse(
            res,
            planId,
            requestedPath,
            'The worktree Git identity changed after preview',
          );
          return;
        }
        const current = candidateMap(result.candidates);
        const planned = candidateMap(plan.candidates);
        if (plan.executed && current.size === 0) {
          res.status(200).json(
            responseForPlan(plan, {
              blocked: false,
              beforeBytes: 0,
              afterBytes: 0,
              releasedBytes: 0,
            }),
          );
          return;
        }
        if (
          current.size !== planned.size ||
          [...planned].some(
            ([relative, candidate]) =>
              current.get(relative)?.fingerprint !== candidate.fingerprint,
          )
        ) {
          staleResponse(
            res,
            planId,
            requestedPath,
            'The build output changed after preview',
          );
          return;
        }
        if (plan.executed) {
          staleResponse(
            res,
            planId,
            requestedPath,
            'The release plan was already executed',
          );
          return;
        }
        for (const candidate of plan.candidates) {
          await removeCandidate(candidate, runtime);
        }
        plan.executed = true;
        runtime.generationGuard?.assertOpen();
        res.status(200).json(
          responseForPlan(plan, {
            blocked: false,
            beforeBytes: plan.candidates.reduce(
              (total, candidate) => total + candidate.beforeBytes,
              0,
            ),
            afterBytes: 0,
            releasedBytes: plan.candidates.reduce(
              (total, candidate) => total + candidate.beforeBytes,
              0,
            ),
          }),
        );
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        if (error instanceof Error && error.message === 'release plan stale') {
          staleResponse(
            res,
            planId,
            requestedPath,
            'The build output changed during release',
          );
          return;
        }
        await sendGitError(
          res,
          error,
          `POST ${EXECUTE_PATH}`,
          deps.sendBridgeError,
          runtime.workspaceCwd,
        );
      }
    });
  });
}
