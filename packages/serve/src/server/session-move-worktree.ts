/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  GitWorktreeService,
  WORKTREE_SESSION_FILE,
  createWorktreeSessionMarkerExclusive,
  readWorktreeSessionMarkerStrict,
  worktreeBranchForSlug,
  worktreeHasWork,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { findFirstMaintainableRecord } from '@qwen-code/qwen-code-core/services/session-move-helpers.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type {
  DaemonSessionMoveWorktreeOutcome,
  DaemonWorktreeInfo,
} from '@qwen-code/sdk/daemon';
import { normalizeSessionIdForLookup } from '../support/config/session-id.js';
import { cloneEnvironment } from '../workspace-git-clone.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { readRuntimeWorktreeRootForRoute } from './worktree-root.js';

const execFileAsync = promisify(execFile);

const GIT_NO_EXEC_CONFIG = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
] as const;

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const WORKTREE_SESSION_TMP_PATTERN = new RegExp(
  `^${WORKTREE_SESSION_FILE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[^/]*\\.tmp$`,
);

export type RepoRelationship =
  | 'shared_common_dir'
  | 'separate_clone'
  | 'different_repo';

export interface WorktreeMovePlanNone {
  readonly kind: 'none';
}

export interface WorktreeMovePlanDetachMissing {
  readonly kind: 'detach_missing';
}

export interface WorktreeMovePlanDetachCrossRepo {
  readonly kind: 'detach_cross_repo';
  readonly sidecar: WorktreeSession;
  readonly sourceWorktreeReal: string;
  readonly sourceWtService: GitWorktreeService;
  readonly sourceBranch: string;
  readonly worktreeRoot?: string;
}

export interface WorktreeMovePlanMigrateSameRepo {
  readonly kind: 'migrate_same_repo';
  readonly relation: 'shared_common_dir' | 'separate_clone';
  readonly sidecar: WorktreeSession;
  readonly sourceWorktreeReal: string;
  readonly sourceWtService: GitWorktreeService;
  readonly targetWtService: GitWorktreeService;
  readonly targetWorkspaceCwd: string;
  readonly targetRepoTopLevel: string;
  readonly headCommit: string;
  readonly sourceBranch: string;
  readonly worktreeRoot?: string;
}

export type WorktreeMovePlan =
  | WorktreeMovePlanNone
  | WorktreeMovePlanDetachMissing
  | WorktreeMovePlanDetachCrossRepo
  | WorktreeMovePlanMigrateSameRepo;

export interface StagedWorktreeMove {
  readonly plan: WorktreeMovePlan;
  readonly targetCwd?: string;
  readonly targetWorktreeSession?: WorktreeSession | null;
  readonly targetWorktreePath?: string;
  readonly targetSlug?: string;
  readonly createdTargetBranch?: string;
}

export interface WorktreeMoveFinalResult {
  readonly worktree?: DaemonWorktreeInfo;
  readonly worktreeOutcome?: DaemonSessionMoveWorktreeOutcome;
  readonly preservedWorktreePath?: string;
}

export interface WorktreeMoveSessionEntry {
  /** Requested id (used for error reporting). */
  readonly sessionId: string;
  /** On-disk session id resolved for the requested id. */
  readonly persistedSessionId: string;
  readonly plan: WorktreeMovePlan;
}

export interface StagedWorktreeMoveEntry {
  readonly sessionId: string;
  readonly persistedSessionId: string;
  readonly staged: StagedWorktreeMove;
}

async function runGitText(
  cwd: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    [...GIT_NO_EXEC_CONFIG, ...args],
    {
      cwd,
      encoding: 'utf8',
      env: cloneEnvironment(),
      maxBuffer: GIT_MAX_BUFFER,
    },
  );
  return stdout;
}

async function runGitBuffer(
  cwd: string,
  args: readonly string[],
): Promise<Buffer> {
  const { stdout } = await execFileAsync(
    'git',
    [...GIT_NO_EXEC_CONFIG, ...args],
    {
      cwd,
      encoding: 'buffer',
      env: cloneEnvironment(),
      maxBuffer: GIT_MAX_BUFFER,
    },
  );
  return stdout;
}

async function runGitWithStdin(
  cwd: string,
  args: readonly string[],
  input: Buffer,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', [...GIT_NO_EXEC_CONFIG, ...args], {
      cwd,
      env: cloneEnvironment(),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(stderr.trim() || `git ${args.join(' ')} exited ${code}`),
        );
      }
    });
    child.stdin.on('error', () => {
      // Child may exit early on apply error; close handler reports the failure.
    });
    child.stdin.end(input);
  });
}

async function resolveGitCommonDirReal(dir: string): Promise<string | null> {
  try {
    const raw = (
      await runGitText(dir, ['rev-parse', '--git-common-dir'])
    ).trim();
    if (!raw) return null;
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(dir, raw);
    return await fs.promises.realpath(resolved).catch(() => resolved);
  } catch {
    return null;
  }
}

async function getRootCommits(dir: string): Promise<string[]> {
  try {
    const raw = await runGitText(dir, ['rev-list', '--max-parents=0', 'HEAD']);
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function isShallowRepository(dir: string): Promise<boolean> {
  try {
    const raw = (
      await runGitText(dir, ['rev-parse', '--is-shallow-repository'])
    ).trim();
    return raw === 'true';
  } catch {
    return false;
  }
}

export function normalizeGitRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let normalized = trimmed;
  const scpMatch = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(normalized);
  if (scpMatch && !normalized.includes('://')) {
    normalized = `${scpMatch[1]!.toLowerCase()}/${scpMatch[2]!}`;
  } else {
    try {
      const parsed = new URL(normalized);
      normalized = `${parsed.hostname.toLowerCase()}${parsed.pathname}`;
    } catch {
      return null;
    }
  }
  normalized = normalized.replace(/\/+$/, '').replace(/\.git$/i, '');
  return normalized.length > 0 ? normalized : null;
}

async function getNormalizedOriginUrl(dir: string): Promise<string | null> {
  try {
    const raw = (await runGitText(dir, ['remote', 'get-url', 'origin'])).trim();
    return normalizeGitRemoteUrl(raw);
  } catch {
    return null;
  }
}

export async function classifyRepoRelationship(
  sourceDir: string,
  targetDir: string,
): Promise<RepoRelationship> {
  const [sourceCommonDir, targetCommonDir] = await Promise.all([
    resolveGitCommonDirReal(sourceDir),
    resolveGitCommonDirReal(targetDir),
  ]);
  if (!sourceCommonDir || !targetCommonDir) {
    return 'different_repo';
  }
  if (sourceCommonDir === targetCommonDir) {
    return 'shared_common_dir';
  }
  const [sourceRoots, targetRoots] = await Promise.all([
    getRootCommits(sourceDir),
    getRootCommits(targetDir),
  ]);
  if (sourceRoots.length > 0 && targetRoots.length > 0) {
    const targetRootSet = new Set(targetRoots);
    if (sourceRoots.some((sha) => targetRootSet.has(sha))) {
      return 'separate_clone';
    }
  }
  const [sourceShallow, targetShallow] = await Promise.all([
    isShallowRepository(sourceDir),
    isShallowRepository(targetDir),
  ]);
  if (sourceShallow || targetShallow) {
    const [sourceOrigin, targetOrigin] = await Promise.all([
      getNormalizedOriginUrl(sourceDir),
      getNormalizedOriginUrl(targetDir),
    ]);
    if (sourceOrigin && targetOrigin && sourceOrigin === targetOrigin) {
      return 'separate_clone';
    }
  }
  return 'different_repo';
}

function isWithinRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readFirstTranscriptCwd(
  source: SessionService,
  sessionId: string,
): Promise<string | null> {
  const filePath = source.getSessionTranscriptPath(sessionId);
  const handle = await fs.promises.open(filePath, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const first = await findFirstMaintainableRecord(handle, filePath);
    return typeof first?.record.cwd === 'string' ? first.record.cwd : null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function copyOverlayEntryContained(
  srcTop: string,
  targetTop: string,
  realTargetTop: string,
  rel: string,
): Promise<void> {
  const dst = path.join(targetTop, rel);
  const exists = await fs.promises
    .lstat(dst)
    .then(() => true)
    .catch(() => false);
  if (exists) {
    throw new Error(`Target worktree already contains ${rel}`);
  }
  const parent = path.dirname(dst);
  let ancestor = parent;
  while (
    !(await fs.promises
      .lstat(ancestor)
      .then(() => true)
      .catch(() => false))
  ) {
    const up = path.dirname(ancestor);
    if (up === ancestor) break;
    ancestor = up;
  }
  const realAncestor = await fs.promises
    .realpath(ancestor)
    .catch(() => ancestor);
  if (!isWithinRoot(realAncestor, realTargetTop)) {
    throw new Error(`Target ancestor for ${rel} escapes the worktree`);
  }
  await fs.promises.mkdir(parent, { recursive: true });
  const realParent = await fs.promises.realpath(parent).catch(() => parent);
  if (!isWithinRoot(realParent, realTargetTop)) {
    throw new Error(`Target parent for ${rel} escapes the worktree`);
  }
  const src = path.join(srcTop, rel);
  const stat = await fs.promises.lstat(src);
  if (stat.isSymbolicLink()) {
    await fs.promises.symlink(await fs.promises.readlink(src), dst);
  } else if (stat.isFile()) {
    await fs.promises.copyFile(src, dst);
    await fs.promises.chmod(dst, stat.mode);
  } else {
    throw new Error(`Unsupported untracked entry type for ${rel}`);
  }
}

async function listDeletedToDirectory(repoTop: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await runGitText(repoTop, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '-z',
    ]);
  } catch {
    return [];
  }
  const records = raw.split('\0');
  const removed: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length < 4 || record[2] !== ' ') continue;
    if (record[0] === 'R' || record[0] === 'C') {
      i++;
      continue;
    }
    if (record[0] !== 'D' && record[1] !== 'D') continue;
    const rel = record.slice(3);
    if (!rel) continue;
    const isDir = await fs.promises
      .lstat(path.join(repoTop, rel))
      .then((st) => st.isDirectory())
      .catch(() => false);
    if (isDir) removed.push(rel);
  }
  return removed;
}

async function carryDirtyStateAcrossRepos(
  sourceWorktreePath: string,
  targetWorktreePath: string,
): Promise<void> {
  const stagedPatch = await runGitBuffer(sourceWorktreePath, [
    '--no-optional-locks',
    'diff',
    '--cached',
    '--binary',
    'HEAD',
  ]);
  if (stagedPatch.length > 0) {
    await runGitWithStdin(
      targetWorktreePath,
      ['apply', '--index', '--whitespace=nowarn'],
      stagedPatch,
    );
  }
  const unstagedPatch = await runGitBuffer(sourceWorktreePath, [
    '--no-optional-locks',
    'diff',
    '--binary',
  ]);
  if (unstagedPatch.length > 0) {
    await runGitWithStdin(
      targetWorktreePath,
      ['apply', '--whitespace=nowarn'],
      unstagedPatch,
    );
  }

  const realTargetTop = await fs.promises
    .realpath(targetWorktreePath)
    .catch(() => targetWorktreePath);
  const deletedToDir = await listDeletedToDirectory(sourceWorktreePath);
  for (const rel of deletedToDir) {
    const targetFile = path.join(targetWorktreePath, rel);
    const st = await fs.promises.lstat(targetFile).catch(() => null);
    if (!st || !st.isFile()) continue;
    const realParent = await fs.promises
      .realpath(path.dirname(targetFile))
      .catch(() => path.dirname(targetFile));
    if (!isWithinRoot(realParent, realTargetTop)) continue;
    await fs.promises.unlink(targetFile).catch(() => undefined);
  }

  const untrackedRaw = await runGitText(sourceWorktreePath, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '--full-name',
    '-z',
  ]).catch(() => '');
  const untrackedFiles = untrackedRaw
    .split('\0')
    .filter(
      (rel) =>
        rel.length > 0 &&
        rel !== WORKTREE_SESSION_FILE &&
        !WORKTREE_SESSION_TMP_PATTERN.test(rel),
    );
  for (const rel of untrackedFiles) {
    await copyOverlayEntryContained(
      sourceWorktreePath,
      targetWorktreePath,
      realTargetTop,
      rel,
    );
  }
}

function allocateAvailableSlug(
  preferredSlug: string,
  targetWtService: GitWorktreeService,
): string {
  const baseSlug =
    GitWorktreeService.validateUserWorktreeSlug(preferredSlug) === null
      ? preferredSlug
      : GitWorktreeService.generateAutoSlug();
  if (!fs.existsSync(targetWtService.getUserWorktreePath(baseSlug))) {
    return baseSlug;
  }
  for (let i = 2; i <= 99; i++) {
    const candidate = `${baseSlug}-${i}`;
    if (
      GitWorktreeService.validateUserWorktreeSlug(candidate) === null &&
      !fs.existsSync(targetWtService.getUserWorktreePath(candidate))
    ) {
      return candidate;
    }
  }
  return GitWorktreeService.generateAutoSlug();
}

function toDaemonWorktreeInfo(sidecar: WorktreeSession): DaemonWorktreeInfo {
  return {
    slug: sidecar.slug,
    path: sidecar.worktreePath,
    branch: sidecar.worktreeBranch,
    ...(sidecar.worktreeBase || sidecar.originalHeadCommit
      ? { baseCommit: sidecar.worktreeBase ?? sidecar.originalHeadCommit }
      : {}),
    ...(sidecar.originalBranch ? { baseBranch: sidecar.originalBranch } : {}),
    ...(sidecar.dependsOnSessionIds
      ? { dependsOnSessionIds: sidecar.dependsOnSessionIds }
      : {}),
  };
}

export async function preflightWorktreeSessionMove(params: {
  sessionId: string;
  persistedSessionId: string;
  source: SessionService;
  target: SessionService;
  sourceRuntime?: WorkspaceRuntime;
  targetRuntime?: WorkspaceRuntime;
}): Promise<WorktreeMovePlan> {
  const {
    sessionId,
    persistedSessionId,
    source,
    target,
    sourceRuntime,
    targetRuntime,
  } = params;
  const sidecarPath = source.getWorktreeSessionPath(persistedSessionId);
  const read = await readWorktreeSessionStrict(sidecarPath);
  if (read.state === 'missing') {
    return { kind: 'none' };
  }
  if (read.state === 'invalid') {
    throw new SessionMoveError(sessionId, 'worktree');
  }
  const sidecar = read.session;
  if (
    sidecar.worktreeRemoved !== undefined ||
    !fs.existsSync(sidecar.worktreePath)
  ) {
    return { kind: 'detach_missing' };
  }

  const sourceWorktreeReal = await fs.promises
    .realpath(sidecar.worktreePath)
    .catch(() => sidecar.worktreePath);

  const marker = await readWorktreeSessionMarkerStrict(sourceWorktreeReal);
  if (marker.state === 'invalid') {
    throw new SessionMoveError(sessionId, 'worktree_occupied');
  }
  if (marker.state === 'valid') {
    const markerOwner = normalizeSessionIdForLookup(marker.sessionId);
    if (
      markerOwner !== normalizeSessionIdForLookup(persistedSessionId) &&
      markerOwner !== normalizeSessionIdForLookup(sessionId)
    ) {
      throw new SessionMoveError(sessionId, 'worktree_occupied');
    }
  }

  const sourceWorktreeRoot = sourceRuntime
    ? readRuntimeWorktreeRootForRoute(sourceRuntime).normalized
    : undefined;
  const sourceWtService = new GitWorktreeService(
    sidecar.originalCwd || source.getProjectRoot(),
    sourceWorktreeRoot ? { worktreeRoot: sourceWorktreeRoot } : undefined,
  );
  const branchInfo =
    await sourceWtService.getRegisteredWorktreeBranch(sourceWorktreeReal);
  if (!branchInfo || !branchInfo.headCommit) {
    throw new SessionMoveError(sessionId, 'worktree');
  }

  const unmerged = (
    await runGitText(sourceWorktreeReal, ['ls-files', '-u']).catch(() => '')
  ).trim();
  if (unmerged.length > 0) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }

  const targetWorkspaceCwd =
    targetRuntime?.workspaceCwd ?? target.getProjectRoot();
  const relation = await classifyRepoRelationship(
    sourceWorktreeReal,
    targetWorkspaceCwd,
  );
  if (relation === 'different_repo') {
    return {
      kind: 'detach_cross_repo',
      sidecar,
      sourceWorktreeReal,
      sourceWtService,
      sourceBranch: branchInfo.branch,
      ...(sourceWorktreeRoot ? { worktreeRoot: sourceWorktreeRoot } : {}),
    };
  }

  // Same-repo migration carries tracked and untracked changes into the new
  // worktree and removes the source checkout. Refuse when the source holds
  // state that carry cannot represent (ignored files, hidden index bits,
  // paused git operations, populated gitlinks) so removal cannot lose it.
  const uncarried = await worktreeHasWork(sourceWorktreeReal, undefined, {
    ...(sourceWorktreeRoot ? { worktreeRoot: sourceWorktreeRoot } : {}),
    uncarriedOnly: true,
  }).catch(() => true);
  if (uncarried) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }

  const targetWorktreeRoot = targetRuntime
    ? readRuntimeWorktreeRootForRoute(targetRuntime).normalized
    : undefined;
  const targetWtService = new GitWorktreeService(
    targetWorkspaceCwd,
    targetWorktreeRoot ? { worktreeRoot: targetWorktreeRoot } : undefined,
  );
  const targetRepoTopLevel =
    (await targetWtService.getRepoTopLevel()) ?? targetWorkspaceCwd;

  return {
    kind: 'migrate_same_repo',
    relation,
    sidecar,
    sourceWorktreeReal,
    sourceWtService,
    targetWtService,
    targetWorkspaceCwd,
    targetRepoTopLevel,
    headCommit: branchInfo.headCommit,
    sourceBranch: branchInfo.branch,
    ...(sourceWorktreeRoot ? { worktreeRoot: sourceWorktreeRoot } : {}),
  };
}

export async function preflightWorktreeSessionMoves(params: {
  sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly persistedSessionId: string;
  }>;
  source: SessionService;
  target: SessionService;
  sourceRuntime?: WorkspaceRuntime;
  targetRuntime?: WorkspaceRuntime;
}): Promise<WorktreeMoveSessionEntry[]> {
  const { sessions, source, target, sourceRuntime, targetRuntime } = params;
  const entries: WorktreeMoveSessionEntry[] = [];
  for (const session of sessions) {
    const plan = await preflightWorktreeSessionMove({
      sessionId: session.sessionId,
      persistedSessionId: session.persistedSessionId,
      source,
      target,
      sourceRuntime,
      targetRuntime,
    });
    entries.push({
      sessionId: session.sessionId,
      persistedSessionId: session.persistedSessionId,
      plan,
    });
  }
  return entries;
}

export async function stageWorktreeSessionMoves(params: {
  entries: readonly WorktreeMoveSessionEntry[];
  target: SessionService;
  source?: SessionService;
}): Promise<{
  staged: StagedWorktreeMoveEntry[];
  relocations: Map<
    string,
    { cwd: string; worktreeSession: WorktreeSession | null }
  >;
}> {
  const { entries, target, source } = params;
  const staged: StagedWorktreeMoveEntry[] = [];
  const relocations = new Map<
    string,
    { cwd: string; worktreeSession: WorktreeSession | null }
  >();
  try {
    for (const entry of entries) {
      if (entry.plan.kind === 'none') continue;
      const stagedMove = await stageWorktreeSessionMove({
        sessionId: entry.sessionId,
        persistedSessionId: entry.persistedSessionId,
        plan: entry.plan,
      });
      staged.push({
        sessionId: entry.sessionId,
        persistedSessionId: entry.persistedSessionId,
        staged: stagedMove,
      });
      relocations.set(entry.persistedSessionId, {
        cwd: stagedMove.targetCwd ?? target.getProjectRoot(),
        worktreeSession: stagedMove.targetWorktreeSession ?? null,
      });
    }
    if (source) {
      const mappings: Array<{ source: string; target: string }> = [];
      for (const entry of staged) {
        if (
          entry.staged.plan.kind !== 'migrate_same_repo' ||
          !entry.staged.targetWorktreePath
        ) {
          continue;
        }
        for (const candidate of [
          entry.staged.plan.sourceWorktreeReal,
          entry.staged.plan.sidecar.worktreePath,
        ]) {
          mappings.push({
            source: candidate,
            target: entry.staged.targetWorktreePath,
          });
        }
      }
      mappings.sort((a, b) => b.source.length - a.source.length);
      for (const entry of entries) {
        if (entry.plan.kind !== 'none') continue;
        const cwd = await readFirstTranscriptCwd(
          source,
          entry.persistedSessionId,
        );
        if (!cwd) continue;
        const mapping = mappings.find((candidate) =>
          isWithinRoot(cwd, candidate.source),
        );
        if (!mapping) continue;
        const relative = path.relative(mapping.source, cwd);
        relocations.set(entry.persistedSessionId, {
          cwd: relative ? path.join(mapping.target, relative) : mapping.target,
          worktreeSession: null,
        });
      }
    }
  } catch (error) {
    await rollbackWorktreeSessionMoves(staged);
    throw error;
  }
  return { staged, relocations };
}

export async function rollbackWorktreeSessionMoves(
  staged: readonly StagedWorktreeMoveEntry[],
): Promise<void> {
  for (const entry of [...staged].reverse()) {
    await rollbackWorktreeSessionMove(entry.staged);
  }
}

export async function finalizeWorktreeSessionMoves(params: {
  staged: readonly StagedWorktreeMoveEntry[];
  rootSessionId: string;
  target: SessionService;
  onWarning?: (message: string) => void;
}): Promise<WorktreeMoveFinalResult> {
  const { staged, rootSessionId, target, onWarning } = params;
  let rootResult: WorktreeMoveFinalResult | undefined;
  let firstPreservedPath: string | undefined;
  for (const entry of staged) {
    const result = await finalizeWorktreeSessionMove({
      staged: entry.staged,
      persistedSessionId: entry.persistedSessionId,
      target,
      onWarning,
    });
    firstPreservedPath ??= result.preservedWorktreePath;
    if (entry.sessionId === rootSessionId) rootResult = result;
  }
  const preservedPath = rootResult?.preservedWorktreePath ?? firstPreservedPath;
  return {
    ...(rootResult?.worktree ? { worktree: rootResult.worktree } : {}),
    ...(rootResult?.worktreeOutcome
      ? { worktreeOutcome: rootResult.worktreeOutcome }
      : {}),
    ...(preservedPath ? { preservedWorktreePath: preservedPath } : {}),
  };
}

export async function stageWorktreeSessionMove(params: {
  sessionId: string;
  persistedSessionId: string;
  plan: WorktreeMovePlan;
}): Promise<StagedWorktreeMove> {
  const { sessionId, persistedSessionId, plan } = params;
  if (plan.kind === 'none') {
    return { plan };
  }
  if (plan.kind === 'detach_missing' || plan.kind === 'detach_cross_repo') {
    return {
      plan,
      targetWorktreeSession: null,
    };
  }

  const targetSlug = allocateAvailableSlug(
    plan.sidecar.slug,
    plan.targetWtService,
  );
  let targetWorktreePath: string | undefined;
  let createdTargetBranch: string | undefined;

  try {
    const currentBranchInfo =
      await plan.sourceWtService.getRegisteredWorktreeBranch(
        plan.sourceWorktreeReal,
      );
    if (
      !currentBranchInfo ||
      currentBranchInfo.headCommit !== plan.headCommit ||
      currentBranchInfo.branch !== plan.sourceBranch
    ) {
      throw new SessionMoveError(sessionId, 'worktree_conflict');
    }
    if (plan.relation === 'separate_clone') {
      await runGitText(plan.targetRepoTopLevel, [
        'fetch',
        '--no-tags',
        plan.sourceWorktreeReal,
        'HEAD',
      ]);
    }

    const createResult = await plan.targetWtService.createUserWorktree(
      targetSlug,
      plan.headCommit,
      plan.relation === 'shared_common_dir'
        ? {
            detached: true,
            carryDirtyState: true,
            dirtyStateSource: plan.sourceWorktreeReal,
          }
        : {
            detached: true,
            carryDirtyState: false,
          },
    );
    if (!createResult.success || !createResult.worktree) {
      throw new SessionMoveError(
        sessionId,
        createResult.code === 'worktree_merge_in_progress'
          ? 'worktree_conflict'
          : 'worktree',
      );
    }
    targetWorktreePath = createResult.worktree.path;

    if (plan.relation === 'separate_clone') {
      try {
        await carryDirtyStateAcrossRepos(
          plan.sourceWorktreeReal,
          targetWorktreePath,
        );
      } catch {
        throw new SessionMoveError(sessionId, 'worktree_conflict');
      }
    }

    let recordedBranch = '';
    if (plan.relation === 'shared_common_dir') {
      recordedBranch = plan.sourceBranch;
    } else if (plan.sourceBranch) {
      const existsInTarget = await plan.targetWtService.localBranchExists(
        plan.sourceBranch,
      );
      if (!existsInTarget) {
        await runGitText(targetWorktreePath, [
          'branch',
          plan.sourceBranch,
          plan.headCommit,
        ]);
        createdTargetBranch = plan.sourceBranch;
        await runGitText(targetWorktreePath, [
          'symbolic-ref',
          'HEAD',
          `refs/heads/${plan.sourceBranch}`,
        ]);
        recordedBranch = plan.sourceBranch;
      }
    }

    await createWorktreeSessionMarkerExclusive(
      targetWorktreePath,
      persistedSessionId,
    );

    const targetOriginalBranch = await plan.targetWtService
      .getCurrentBranch()
      .catch(() => plan.sidecar.originalBranch);
    const targetOriginalHeadCommit = await plan.targetWtService
      .getCurrentCommitHash()
      .catch(() => plan.headCommit);

    const targetWorktreeSession: WorktreeSession = {
      slug: targetSlug,
      worktreePath: targetWorktreePath,
      worktreeBranch: recordedBranch,
      originalCwd: plan.targetWorkspaceCwd,
      workspaceCwd: plan.targetWorkspaceCwd,
      originalBranch: targetOriginalBranch,
      originalHeadCommit: targetOriginalHeadCommit,
      worktreeBase:
        plan.sidecar.worktreeBase ??
        plan.sidecar.originalHeadCommit ??
        plan.headCommit,
      ...(plan.sidecar.dependsOnSessionIds
        ? { dependsOnSessionIds: [...plan.sidecar.dependsOnSessionIds] }
        : {}),
    };

    return {
      plan,
      targetCwd: targetWorktreePath,
      targetWorktreeSession,
      targetWorktreePath,
      targetSlug,
      createdTargetBranch,
    };
  } catch (error) {
    if (targetWorktreePath) {
      await plan.targetWtService
        .removeWorktree(targetWorktreePath)
        .catch(() => undefined);
    }
    if (createdTargetBranch) {
      await plan.targetWtService
        .deleteLocalBranch(createdTargetBranch)
        .catch(() => undefined);
    }
    throw error;
  }
}

export async function rollbackWorktreeSessionMove(
  staged: StagedWorktreeMove,
): Promise<void> {
  if (staged.plan.kind !== 'migrate_same_repo') return;
  if (staged.targetWorktreePath) {
    await staged.plan.targetWtService
      .removeWorktree(staged.targetWorktreePath)
      .catch(() => undefined);
  }
  if (staged.createdTargetBranch) {
    await staged.plan.targetWtService
      .deleteLocalBranch(staged.createdTargetBranch)
      .catch(() => undefined);
  }
}

export async function finalizeWorktreeSessionMove(params: {
  staged: StagedWorktreeMove;
  persistedSessionId: string;
  target: SessionService;
  onWarning?: (message: string) => void;
}): Promise<WorktreeMoveFinalResult> {
  const { staged, persistedSessionId, target, onWarning } = params;
  const { plan } = staged;
  if (plan.kind === 'none') {
    return {};
  }
  if (plan.kind === 'detach_missing') {
    return { worktreeOutcome: 'detached_missing_source' };
  }
  if (plan.kind === 'detach_cross_repo') {
    const baseCommit =
      plan.sidecar.worktreeBase ?? plan.sidecar.originalHeadCommit;
    let clean = false;
    try {
      const [hasWork, hasCommits] = await Promise.all([
        worktreeHasWork(plan.sourceWorktreeReal, undefined, {
          ...(plan.worktreeRoot ? { worktreeRoot: plan.worktreeRoot } : {}),
        }),
        plan.sourceWtService.hasUnmergedWorktreeCommits(
          plan.sidecar.slug,
          baseCommit || undefined,
        ),
      ]);
      clean = !hasWork && !hasCommits;
    } catch (error) {
      onWarning?.(
        `moveSession: failed to inspect source worktree "${plan.sourceWorktreeReal}" for ${persistedSessionId}: ${error}`,
      );
    }
    if (clean) {
      const removal = await plan.sourceWtService
        .removeWorktree(plan.sourceWorktreeReal)
        .catch((error) => ({ success: false, error: String(error) }));
      if (removal.success) {
        if (
          plan.sourceBranch &&
          plan.sourceBranch === worktreeBranchForSlug(plan.sidecar.slug)
        ) {
          await plan.sourceWtService
            .deleteLocalBranch(plan.sourceBranch)
            .catch(() => undefined);
        }
        return { worktreeOutcome: 'detached_cleaned_source' };
      }
      onWarning?.(
        `moveSession: failed to remove source worktree "${plan.sourceWorktreeReal}" for ${persistedSessionId}: ${removal.error ?? 'unknown error'}`,
      );
    }
    await fs.promises
      .unlink(path.join(plan.sourceWorktreeReal, WORKTREE_SESSION_FILE))
      .catch(() => undefined);
    return {
      worktreeOutcome: 'detached_kept_source',
      preservedWorktreePath: plan.sourceWorktreeReal,
    };
  }

  let effectiveSidecar = staged.targetWorktreeSession!;
  const targetWorktreePath = staged.targetWorktreePath!;

  if (plan.relation === 'shared_common_dir' && plan.sourceBranch) {
    let attached = false;
    try {
      await plan.sourceWtService.detachCheckout(plan.sourceWorktreeReal);
      const branchTip = (
        await runGitText(targetWorktreePath, [
          'rev-parse',
          '--verify',
          `refs/heads/${plan.sourceBranch}`,
        ])
      ).trim();
      if (branchTip === plan.headCommit) {
        await runGitText(targetWorktreePath, [
          'symbolic-ref',
          'HEAD',
          `refs/heads/${plan.sourceBranch}`,
        ]);
        attached = true;
      }
    } catch (error) {
      onWarning?.(
        `moveSession: failed to transfer branch "${plan.sourceBranch}" for ${persistedSessionId}: ${error}`,
      );
    }
    if (!attached) {
      effectiveSidecar = { ...effectiveSidecar, worktreeBranch: '' };
      await writeWorktreeSession(
        target.getWorktreeSessionPath(persistedSessionId),
        effectiveSidecar,
      ).catch((error) => {
        onWarning?.(
          `moveSession: failed to update detached worktree sidecar for ${persistedSessionId}: ${error}`,
        );
      });
    }
  }

  const removal = await plan.sourceWtService
    .removeWorktree(plan.sourceWorktreeReal)
    .catch((error) => ({ success: false, error: String(error) }));
  if (!removal.success) {
    onWarning?.(
      `moveSession: failed to remove source worktree "${plan.sourceWorktreeReal}" for ${persistedSessionId}: ${removal.error ?? 'unknown error'}`,
    );
  } else if (
    plan.relation === 'separate_clone' &&
    plan.sourceBranch &&
    plan.sourceBranch === worktreeBranchForSlug(plan.sidecar.slug)
  ) {
    await plan.sourceWtService
      .deleteLocalBranch(plan.sourceBranch)
      .catch(() => undefined);
  }

  return {
    worktree: toDaemonWorktreeInfo(effectiveSidecar),
    worktreeOutcome: 'migrated',
  };
}
