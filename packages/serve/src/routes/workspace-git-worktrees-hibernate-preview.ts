/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { Application } from 'express';
import { parse as parseYaml } from 'yaml';
import { probeExistingGitIndexLock } from '@qwen-code/qwen-code-core/services/git-index-lock.js';
import {
  WORKTREE_SESSION_FILE,
  hasHiddenIndexBit,
  worktreeHasPendingGitOperation,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  disposableSubpathsUnderIgnoredDir,
  isDisposableIgnoredEntry,
} from '@qwen-code/qwen-code-core/services/worktree-disposable-paths.js';
import {
  DEFAULT_SNAPSHOT_MAX_BYTES,
  DEFAULT_SNAPSHOT_MAX_FILES,
  serializeWorktreeSnapshotMeta,
  WORKTREE_SNAPSHOT_SCHEMA_VERSION,
  type WorktreeSnapshotMeta,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  runGitCapture,
  streamGitRecords,
} from '@qwen-code/qwen-code-core/utils/git-branches.js';
import {
  listGitWorktrees,
  realpathOnDiskOrSelfAsync,
  worktreeAdminHoldsModules,
  worktreeHoldsSubmodules,
  type GitWorktreeEntry,
  type NestedRepositoryAnswer,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { openNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import type {
  DaemonGitWorktreeHibernateBuildOutputs,
  DaemonGitWorktreeHibernateDependencies,
  DaemonGitWorktreeHibernateDependencyRootKind,
  DaemonGitWorktreeHibernatePreviewResult,
  DaemonGitWorktreeHibernateRestoreRequirements,
  DaemonGitWorktreeHibernateSnapshot,
} from '@qwen-code/sdk/daemon';
import {
  DEFAULT_STORAGE_INVENTORY_MAX_DEPTH,
  DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
  DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES,
  InventoryBudget,
  previewFileBytes,
} from '../daemon-storage-inventory.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import { tryReadRuntimeWorktreeRoot } from '../server/worktree-root.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
  verifiedWorktreeGitDir,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';
import { sendGitError } from './workspace-git-branches.js';
import { resolveWorktreesOwnership } from './workspace-git-worktrees-ownership.js';

const PREVIEW_PATH = '/workspaces/:workspace/git/worktrees/hibernate/preview';
const ROUTE_LABEL = `POST ${PREVIEW_PATH}`;
const MAX_PACKAGE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_MODULES_YAML_BYTES = 16 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;
const MAX_NVMRC_BYTES = 1024;
const PROCESS_PROBE_TIMEOUT_MS = 5_000;
const PROCESS_PROBE_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_STATUS_MAX_BUFFER = 64 * 1024 * 1024;
const PACKAGE_MANAGER_SPEC_RE = /^([a-z0-9._-]+)@([^+\s]+)(?:\+[^\s]+)?$/i;
const PNPM_INSTALL_COMMAND = 'corepack pnpm install --frozen-lockfile';
const PNPM_BUILD_COMMAND = 'corepack pnpm run build';

export const SUPPORTED_HIBERNATE_PREVIEW_PLATFORMS: ReadonlySet<NodeJS.Platform> =
  new Set(['linux', 'darwin']);

export function isHibernatePreviewPlatformSupported(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return SUPPORTED_HIBERNATE_PREVIEW_PLATFORMS.has(platform);
}

const PENDING_OPERATION_MARKERS = [
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'BISECT_START',
  'MERGE_AUTOSTASH',
] as const;

const execFileAsync = promisify(execFile);

type CountLiveSessions = (
  registry: WorkspaceRegistry,
  worktreePath: string,
  consume?: () => boolean,
) => Promise<{ sessions: number; unknown: number }>;

type ContainedFileRead =
  | { kind: 'ok'; buffer: Buffer }
  | { kind: 'missing' }
  | { kind: 'symlink' }
  | { kind: 'not_file' }
  | { kind: 'cross_mount' }
  | { kind: 'too_large' }
  | { kind: 'error' };

type DirectoryMeasureResult =
  | { ok: true; bytes: number }
  | {
      ok: false;
      reason:
        | 'inventory_budget_exhausted'
        | 'worktree_cross_mount'
        | 'worktree_mount_unknown'
        | 'nested_repository'
        | 'worktree_symlink_escape'
        | 'inventory_scan_failed';
    };

interface BudgetState {
  budget: InventoryBudget;
  exhausted: boolean;
  consume: () => boolean;
  canContinue: () => boolean;
}

interface PreviewContext {
  realPath: string;
  gitDir: string;
  worktreeDev: number;
  env: Readonly<NodeJS.ProcessEnv> | undefined;
  configuredWorktreeRoot: string | undefined;
  mountPoints: readonly string[] | undefined;
  signal: AbortSignal;
  budgetState: BudgetState;
  reasons: Set<string>;
}

interface DisposableMatcher {
  dirs: Set<string>;
  files: Set<string>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function contains(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..')
  );
}

function normalizeRel(raw: string): string {
  const trimmed = raw
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/^(?:\.\/)+/, '');
  return trimmed === '.' ? '' : trimmed;
}

function isProtectedRel(relativePath: string): boolean {
  const first = normalizeRel(relativePath).split('/')[0]?.toLowerCase();
  return first === '.git' || first === WORKTREE_SESSION_FILE.toLowerCase();
}

function isExcludedByDisposableMatcher(
  relativePath: string,
  matcher: DisposableMatcher,
): boolean {
  const normalized = normalizeRel(relativePath);
  if (!normalized) return false;
  const first = normalized.split('/')[0];
  if (first === '.git' || first === WORKTREE_SESSION_FILE) return true;
  if (matcher.files.has(normalized) || matcher.dirs.has(normalized))
    return true;
  let slash = normalized.indexOf('/');
  while (slash !== -1) {
    if (matcher.dirs.has(normalized.slice(0, slash))) return true;
    slash = normalized.indexOf('/', slash + 1);
  }
  return false;
}

async function lstatOrNull(target: string): Promise<Stats | null | undefined> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
}

async function readContainedRegularFile(
  filePath: string,
  worktreeDev: number,
  maxBytes: number,
): Promise<ContainedFileRead> {
  const stat = await lstatOrNull(filePath);
  if (stat === null) return { kind: 'missing' };
  if (stat === undefined) return { kind: 'error' };
  if (stat.isSymbolicLink()) return { kind: 'symlink' };
  if (!stat.isFile()) return { kind: 'not_file' };
  if (stat.dev !== worktreeDev) return { kind: 'cross_mount' };
  if (stat.size > maxBytes) return { kind: 'too_large' };

  let handle: fs.FileHandle | undefined;
  try {
    handle = await openNoFollow(filePath);
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) return { kind: 'not_file' };
    if (fdStat.dev !== worktreeDev) return { kind: 'cross_mount' };
    if (fdStat.size > maxBytes) return { kind: 'too_large' };
    const buffer = Buffer.alloc(fdStat.size);
    let offset = 0;
    while (offset < fdStat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        fdStat.size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return {
      kind: 'ok',
      buffer: offset === buffer.length ? buffer : buffer.subarray(0, offset),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    if (code === 'ELOOP') return { kind: 'symlink' };
    return { kind: 'error' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function recordFileReadFailure(
  read: Exclude<ContainedFileRead, { kind: 'ok' }>,
  reasons: Set<string>,
  codes: { missing: string; symlink: string; invalid: string },
): void {
  if (read.kind === 'missing') reasons.add(codes.missing);
  else if (read.kind === 'symlink') reasons.add(codes.symlink);
  else if (read.kind === 'cross_mount') reasons.add('worktree_cross_mount');
  else reasons.add(codes.invalid);
}

function parsePackageManagerSpec(
  raw: string,
): { name: string; normalized: string } | null {
  const match = PACKAGE_MANAGER_SPEC_RE.exec(raw.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  return { name, normalized: `${name}@${match[2]!}` };
}

function parseModulesYaml(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.startsWith('{')) {
      try {
        return asRecord(JSON.parse(trimmed));
      } catch {
        return asRecord(parseYaml(trimmed));
      }
    }
    return asRecord(parseYaml(trimmed));
  } catch {
    return null;
  }
}

async function mountPointsUnder(root: string): Promise<string[] | undefined> {
  if (process.platform !== 'linux') return [];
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

export function parseDarwinLsofCwds(stdout: string): string[] {
  const cwds: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('n')) continue;
    const cwd = line.slice(1).trim();
    if (cwd.length > 0) cwds.push(cwd);
  }
  return cwds;
}

async function runDarwinLsofCwd(signal: AbortSignal): Promise<string | null> {
  const args = ['-n', '-P', '-d', 'cwd', '-F', 'n'];
  const binaries = ['lsof', '/usr/sbin/lsof'];
  for (let i = 0; i < binaries.length; i += 1) {
    const bin = binaries[i]!;
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: PROCESS_PROBE_TIMEOUT_MS,
        maxBuffer: PROCESS_PROBE_MAX_BUFFER,
        encoding: 'utf8',
        signal,
      });
      return stdout;
    } catch (error) {
      const err = error as { stdout?: unknown; code?: unknown };
      if (err.code === 'ENOENT' && i + 1 < binaries.length) continue;
      if (
        err.code === 1 &&
        typeof err.stdout === 'string' &&
        err.stdout.length > 0
      ) {
        return err.stdout;
      }
      return null;
    }
  }
  return null;
}

async function probeOwnerProcess(
  worktreePath: string,
  signal: AbortSignal,
): Promise<'none' | 'present' | 'unknown'> {
  const target = await realpathOnDiskOrSelfAsync(worktreePath);
  const ignorable = new Set(['ENOENT', 'ESRCH', 'EACCES', 'EPERM']);
  if (process.platform === 'linux') {
    let entries;
    try {
      entries = await fs.readdir('/proc', { withFileTypes: true });
    } catch {
      return 'unknown';
    }
    for (const entry of entries) {
      if (signal.aborted) return 'unknown';
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
      try {
        const cwd = await fs.readlink(`/proc/${entry.name}/cwd`);
        const cleaned = cwd.endsWith(' (deleted)')
          ? cwd.slice(0, -' (deleted)'.length)
          : cwd;
        const realCwd = await realpathOnDiskOrSelfAsync(cleaned);
        if (contains(target, realCwd)) return 'present';
      } catch (error) {
        if (!ignorable.has((error as NodeJS.ErrnoException).code ?? '')) {
          return 'unknown';
        }
      }
    }
    return 'none';
  }
  if (process.platform === 'darwin') {
    const stdout = await runDarwinLsofCwd(signal);
    if (stdout === null) return 'unknown';
    const cwds = parseDarwinLsofCwds(stdout);
    // At least this daemon's own cwd must appear; empty output fails closed.
    if (cwds.length === 0) return 'unknown';
    for (const cwd of cwds) {
      if (signal.aborted) return 'unknown';
      if (contains(target, await realpathOnDiskOrSelfAsync(cwd))) {
        return 'present';
      }
    }
    return 'none';
  }
  return 'unknown';
}

async function isIgnoredPath(
  ctx: PreviewContext,
  relative: string,
): Promise<boolean | 'unknown'> {
  try {
    await runGitCapture(
      ctx.realPath,
      [
        `--git-dir=${ctx.gitDir}`,
        `--work-tree=${ctx.realPath}`,
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        'check-ignore',
        '--quiet',
        '--no-index',
        '--',
        relative,
      ],
      ctx.env,
    );
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? false : 'unknown';
  }
}

async function hasTrackedPath(
  ctx: PreviewContext,
  relative: string,
): Promise<boolean | 'unknown'> {
  try {
    const { stdout, stderr } = await runGitCapture(
      ctx.realPath,
      [
        `--git-dir=${ctx.gitDir}`,
        `--work-tree=${ctx.realPath}`,
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        'ls-files',
        '-z',
        '--',
        relative,
      ],
      ctx.env,
    );
    return stderr.length > 0 ? 'unknown' : stdout.length > 0;
  } catch {
    return 'unknown';
  }
}

function trackNestedRepoMarkers(
  state: { hasHead: boolean; hasObjects: boolean; hasRefs: boolean },
  entryName: string,
  stat: Stats,
): boolean {
  const lower = entryName.toLowerCase();
  state.hasHead ||= lower === 'head';
  state.hasObjects ||=
    lower === 'objects' && (stat.isDirectory() || stat.isSymbolicLink());
  state.hasRefs ||=
    lower === 'refs' && (stat.isDirectory() || stat.isSymbolicLink());
  return (
    lower === '.git' || (state.hasHead && state.hasObjects && state.hasRefs)
  );
}

async function measureContainedDirectory(
  rootPath: string,
  ctx: PreviewContext,
): Promise<DirectoryMeasureResult> {
  if (ctx.mountPoints === undefined) {
    return { ok: false, reason: 'worktree_mount_unknown' };
  }
  if (ctx.mountPoints.some((mount) => contains(rootPath, mount))) {
    return { ok: false, reason: 'worktree_cross_mount' };
  }
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: rootPath, depth: 0 },
  ];
  let bytes = 0;

  while (stack.length > 0) {
    if (!ctx.budgetState.canContinue()) {
      return { ok: false, reason: 'inventory_budget_exhausted' };
    }
    const current = stack.pop()!;
    const realCurrent = await fs.realpath(current.dir).catch(() => null);
    if (realCurrent === null)
      return { ok: false, reason: 'inventory_scan_failed' };
    if (realCurrent !== current.dir) {
      return { ok: false, reason: 'worktree_symlink_escape' };
    }
    let dirHandle;
    try {
      dirHandle = await fs.opendir(current.dir);
    } catch {
      return { ok: false, reason: 'inventory_scan_failed' };
    }
    const markers = { hasHead: false, hasObjects: false, hasRefs: false };
    for await (const entry of dirHandle) {
      if (!ctx.budgetState.consume()) {
        return { ok: false, reason: 'inventory_budget_exhausted' };
      }
      const entryPath = path.join(current.dir, entry.name);
      const stat = await lstatOrNull(entryPath);
      if (!stat) return { ok: false, reason: 'inventory_scan_failed' };
      if (stat.dev !== ctx.worktreeDev) {
        return { ok: false, reason: 'worktree_cross_mount' };
      }
      if (trackNestedRepoMarkers(markers, entry.name, stat)) {
        return { ok: false, reason: 'nested_repository' };
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const nextDepth = current.depth + 1;
        if (nextDepth > ctx.budgetState.budget.maxDepth) {
          ctx.budgetState.budget.truncated = true;
          ctx.budgetState.exhausted = true;
          return { ok: false, reason: 'inventory_budget_exhausted' };
        }
        stack.push({ dir: entryPath, depth: nextDepth });
      } else if (stat.isFile() && stat.nlink === 1) {
        bytes += previewFileBytes(stat);
      }
    }
  }
  return { ok: true, bytes };
}

async function validateSymlinkTargetUtf8(filePath: string): Promise<boolean> {
  try {
    const raw = await fs.readlink(filePath, { encoding: 'buffer' });
    const text = raw.toString('utf8');
    return !text.includes('\uFFFD') && Buffer.from(text, 'utf8').equals(raw);
  } catch {
    return false;
  }
}

async function collectPackageSubdirs(
  ctx: PreviewContext,
  childName: 'dist' | 'node_modules',
): Promise<{ paths: string[]; failedReason?: string }> {
  const packagesDir = path.join(ctx.realPath, 'packages');
  const packagesStat = await lstatOrNull(packagesDir);
  if (packagesStat === null) return { paths: [] };
  if (packagesStat === undefined) {
    return { paths: [], failedReason: 'inventory_scan_failed' };
  }
  if (packagesStat.isSymbolicLink() || !packagesStat.isDirectory()) {
    return { paths: [] };
  }
  if (packagesStat.dev !== ctx.worktreeDev) {
    return { paths: [], failedReason: 'worktree_cross_mount' };
  }
  let dirHandle;
  try {
    dirHandle = await fs.opendir(packagesDir);
  } catch {
    return { paths: [], failedReason: 'inventory_scan_failed' };
  }
  const found: string[] = [];
  for await (const entry of dirHandle) {
    if (!ctx.budgetState.consume()) {
      return { paths: [], failedReason: 'inventory_budget_exhausted' };
    }
    const pkgStat = await lstatOrNull(path.join(packagesDir, entry.name));
    if (pkgStat === null) continue;
    if (pkgStat === undefined) {
      return { paths: [], failedReason: 'inventory_scan_failed' };
    }
    if (pkgStat.isSymbolicLink() || !pkgStat.isDirectory()) continue;
    if (pkgStat.dev !== ctx.worktreeDev) {
      return { paths: [], failedReason: 'worktree_cross_mount' };
    }
    found.push(path.join('packages', entry.name, childName));
  }
  return { paths: found };
}

async function hasNestedWorktreeDir(
  realPath: string,
  worktreeRoot: string | undefined,
  worktreeDev: number,
): Promise<'present' | 'absent' | 'symlink' | 'cross_mount' | 'unknown'> {
  const roots = new Set<string>(['.qwen/worktrees']);
  const normalizedRoot = worktreeRoot ? normalizeRel(worktreeRoot) : '';
  if (normalizedRoot) roots.add(normalizedRoot);
  for (const rel of roots) {
    const candidate = path.join(realPath, rel);
    const stat = await lstatOrNull(candidate);
    if (stat === null) continue;
    if (stat === undefined) return 'unknown';
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.dev !== worktreeDev) return 'cross_mount';
    if (!stat.isDirectory()) continue;
    try {
      if ((await fs.readdir(candidate)).length > 0) return 'present';
    } catch {
      return 'unknown';
    }
  }
  return 'absent';
}

function emptyPreview(
  targetPath: string,
  reasons: readonly string[],
  rootKind: DaemonGitWorktreeHibernateDependencyRootKind = 'unsupported',
): DaemonGitWorktreeHibernatePreviewResult {
  const uniqueReasons = [...new Set(reasons)];
  if (uniqueReasons.length === 0) uniqueReasons.push('unknown');
  return {
    v: 1,
    path: targetPath,
    eligible: false,
    reasons: uniqueReasons,
    dependencies: {
      present: false,
      rootKind,
      lockfileMatchesInstalled: null,
      estimatedBytes: null,
    },
    buildOutputs: { estimatedBytes: null },
    snapshot: {
      required: false,
      dirty: null,
      eligible: null,
      estimatedSourceBytes: null,
    },
    restoreRequirements: { commands: [], estimatedRestoreFreeBytes: null },
  };
}

async function inspectDependencies(ctx: PreviewContext): Promise<{
  dependencies: DaemonGitWorktreeHibernateDependencies;
  hasBuildScript: boolean;
  nodeVersion?: string;
  lockfileDigest?: string;
}> {
  let packageManagerDeclared: string | undefined;
  let packageManagerInstalled: string | undefined;
  let hasBuildScript = false;
  let nodeVersion: string | undefined;
  let lockfileBuffer: Buffer | undefined;
  let lockfileDigest: string | undefined;
  let lockfileMatchesInstalled: boolean | null = null;

  const pkgRead = await readContainedRegularFile(
    path.join(ctx.realPath, 'package.json'),
    ctx.worktreeDev,
    MAX_PACKAGE_JSON_BYTES,
  );
  if (pkgRead.kind !== 'ok') {
    recordFileReadFailure(pkgRead, ctx.reasons, {
      missing: 'package_json_missing',
      symlink: 'worktree_symlink_escape',
      invalid: 'package_json_invalid',
    });
  } else {
    try {
      const pkg = asRecord(JSON.parse(pkgRead.buffer.toString('utf8')));
      if (!pkg) {
        ctx.reasons.add('package_json_invalid');
      } else {
        packageManagerDeclared = nonEmptyString(pkg['packageManager']);
        if (!packageManagerDeclared) {
          ctx.reasons.add('package_manager_missing');
        } else if (
          parsePackageManagerSpec(packageManagerDeclared)?.name !== 'pnpm'
        ) {
          ctx.reasons.add('unsupported_package_manager');
        }
        hasBuildScript = Boolean(
          nonEmptyString(asRecord(pkg['scripts'])?.['build']),
        );
        nodeVersion = nonEmptyString(asRecord(pkg['engines'])?.['node']);
      }
    } catch {
      ctx.reasons.add('package_json_invalid');
    }
  }

  const nvmrcRead = await readContainedRegularFile(
    path.join(ctx.realPath, '.nvmrc'),
    ctx.worktreeDev,
    MAX_NVMRC_BYTES,
  );
  if (nvmrcRead.kind === 'ok') {
    const line = nvmrcRead.buffer
      .toString('utf8')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.length > 0 && !item.startsWith('#'));
    if (line) nodeVersion = line;
  }

  const lockRead = await readContainedRegularFile(
    path.join(ctx.realPath, 'pnpm-lock.yaml'),
    ctx.worktreeDev,
    MAX_LOCKFILE_BYTES,
  );
  if (lockRead.kind !== 'ok') {
    recordFileReadFailure(lockRead, ctx.reasons, {
      missing: 'lockfile_missing',
      symlink: 'lockfile_symlink',
      invalid: 'lockfile_invalid',
    });
  } else {
    lockfileBuffer = lockRead.buffer;
    lockfileDigest = `sha256:${createHash('sha256').update(lockfileBuffer).digest('hex')}`;
  }

  const nodeModulesPath = path.join(ctx.realPath, 'node_modules');
  const nodeModulesStat = await lstatOrNull(nodeModulesPath);
  let present = false;
  let rootKind: DaemonGitWorktreeHibernateDependencyRootKind = 'missing';
  let estimatedBytes: number | null = null;

  if (nodeModulesStat === null) {
    estimatedBytes = 0;
    ctx.reasons.add('dependencies_missing');
  } else if (nodeModulesStat === undefined) {
    rootKind = 'unsupported';
    ctx.reasons.add('inventory_scan_failed');
  } else if (nodeModulesStat.isSymbolicLink()) {
    present = true;
    rootKind = 'symlink';
    ctx.reasons.add('dependencies_symlink');
  } else if (!nodeModulesStat.isDirectory()) {
    present = true;
    rootKind = 'unsupported';
    ctx.reasons.add('dependencies_unsupported');
  } else {
    present = true;
    rootKind = 'directory';
    let depRootSafe = true;
    if (nodeModulesStat.dev !== ctx.worktreeDev) {
      ctx.reasons.add('worktree_cross_mount');
      depRootSafe = false;
    } else if (
      (await fs.realpath(nodeModulesPath).catch(() => null)) !== nodeModulesPath
    ) {
      ctx.reasons.add('worktree_symlink_escape');
      depRootSafe = false;
    }

    const [nmIgnored, nmTracked] = await Promise.all([
      isIgnoredPath(ctx, 'node_modules'),
      hasTrackedPath(ctx, 'node_modules'),
    ]);
    if (nmIgnored === 'unknown') {
      ctx.reasons.add('git_ignore_status_unknown');
      depRootSafe = false;
    } else if (!nmIgnored) {
      ctx.reasons.add('dependencies_not_ignored');
      depRootSafe = false;
    }
    if (nmTracked === 'unknown') {
      ctx.reasons.add('git_tracked_status_unknown');
      depRootSafe = false;
    } else if (nmTracked) {
      ctx.reasons.add('dependencies_tracked');
      depRootSafe = false;
    }

    const pnpmDirPath = path.join(nodeModulesPath, '.pnpm');
    const pnpmStat = await lstatOrNull(pnpmDirPath);
    let pnpmDirOk = false;
    if (pnpmStat === null) ctx.reasons.add('pnpm_store_missing');
    else if (pnpmStat === undefined) ctx.reasons.add('pnpm_store_invalid');
    else if (pnpmStat.isSymbolicLink()) ctx.reasons.add('dependencies_symlink');
    else if (!pnpmStat.isDirectory()) ctx.reasons.add('pnpm_store_invalid');
    else if (pnpmStat.dev !== ctx.worktreeDev)
      ctx.reasons.add('worktree_cross_mount');
    else pnpmDirOk = true;

    const modulesRead = await readContainedRegularFile(
      path.join(nodeModulesPath, '.modules.yaml'),
      ctx.worktreeDev,
      MAX_MODULES_YAML_BYTES,
    );
    if (modulesRead.kind !== 'ok') {
      recordFileReadFailure(modulesRead, ctx.reasons, {
        missing: 'modules_yaml_missing',
        symlink: 'dependencies_symlink',
        invalid: 'modules_yaml_invalid',
      });
    } else {
      const parsedModules = parseModulesYaml(
        modulesRead.buffer.toString('utf8'),
      );
      if (!parsedModules) {
        ctx.reasons.add('modules_yaml_invalid');
      } else {
        packageManagerInstalled = nonEmptyString(
          parsedModules['packageManager'],
        );
        if (!packageManagerInstalled) {
          ctx.reasons.add('package_manager_installed_missing');
        } else {
          const parsedInstalled = parsePackageManagerSpec(
            packageManagerInstalled,
          );
          const parsedDeclared = packageManagerDeclared
            ? parsePackageManagerSpec(packageManagerDeclared)
            : null;
          if (!parsedInstalled || parsedInstalled.name !== 'pnpm') {
            ctx.reasons.add('unsupported_package_manager');
          } else if (
            parsedDeclared &&
            parsedDeclared.normalized !== parsedInstalled.normalized
          ) {
            ctx.reasons.add('package_manager_mismatch');
          }
        }
        const virtualStore = nonEmptyString(parsedModules['virtualStoreDir']);
        if (
          virtualStore &&
          path.resolve(nodeModulesPath, virtualStore) !== pnpmDirPath &&
          path.resolve(ctx.realPath, virtualStore) !== pnpmDirPath
        ) {
          ctx.reasons.add('pnpm_virtual_store_unsupported');
        }
      }
    }

    if (pnpmDirOk) {
      const installedLock = await readContainedRegularFile(
        path.join(pnpmDirPath, 'lock.yaml'),
        ctx.worktreeDev,
        MAX_LOCKFILE_BYTES,
      );
      if (installedLock.kind !== 'ok') {
        recordFileReadFailure(installedLock, ctx.reasons, {
          missing: 'installed_lockfile_missing',
          symlink: 'dependencies_symlink',
          invalid: 'lockfile_invalid',
        });
      } else if (lockfileBuffer) {
        lockfileMatchesInstalled = lockfileBuffer.equals(installedLock.buffer);
        if (!lockfileMatchesInstalled) ctx.reasons.add('lockfile_mismatch');
      }
    }

    if (depRootSafe && ctx.budgetState.canContinue()) {
      const rootMeasure = await measureContainedDirectory(nodeModulesPath, ctx);
      if (!rootMeasure.ok) {
        ctx.reasons.add(rootMeasure.reason);
      } else {
        let totalDepBytes = rootMeasure.bytes;
        let depScanOk = true;
        const pkgNodeModules = await collectPackageSubdirs(ctx, 'node_modules');
        if (pkgNodeModules.failedReason) {
          ctx.reasons.add(pkgNodeModules.failedReason);
          depScanOk = false;
        } else {
          for (const rel of pkgNodeModules.paths) {
            const abs = path.join(ctx.realPath, rel);
            const stat = await lstatOrNull(abs);
            if (stat === null) continue;
            if (stat === undefined) {
              ctx.reasons.add('inventory_scan_failed');
              depScanOk = false;
              break;
            }
            if (stat.isSymbolicLink()) {
              ctx.reasons.add('dependencies_symlink');
              depScanOk = false;
              break;
            }
            if (!stat.isDirectory()) continue;
            if (stat.dev !== ctx.worktreeDev) {
              ctx.reasons.add('worktree_cross_mount');
              depScanOk = false;
              break;
            }
            const [ignored, tracked] = await Promise.all([
              isIgnoredPath(ctx, rel),
              hasTrackedPath(ctx, rel),
            ]);
            if (ignored === 'unknown' || tracked === 'unknown') {
              ctx.reasons.add(
                ignored === 'unknown'
                  ? 'git_ignore_status_unknown'
                  : 'git_tracked_status_unknown',
              );
              depScanOk = false;
              break;
            }
            if (!ignored || tracked) {
              ctx.reasons.add(
                tracked ? 'dependencies_tracked' : 'dependencies_not_ignored',
              );
              depScanOk = false;
              break;
            }
            const subMeasure = await measureContainedDirectory(abs, ctx);
            if (!subMeasure.ok) {
              ctx.reasons.add(subMeasure.reason);
              depScanOk = false;
              break;
            }
            totalDepBytes += subMeasure.bytes;
          }
        }
        estimatedBytes = depScanOk ? totalDepBytes : null;
      }
    } else if (ctx.budgetState.exhausted) {
      ctx.reasons.add('inventory_budget_exhausted');
    }
  }

  return {
    dependencies: {
      present,
      rootKind,
      ...(packageManagerDeclared !== undefined
        ? { packageManagerDeclared }
        : {}),
      ...(packageManagerInstalled !== undefined
        ? { packageManagerInstalled }
        : {}),
      lockfileMatchesInstalled,
      estimatedBytes,
    },
    hasBuildScript,
    nodeVersion,
    lockfileDigest,
  };
}

async function inspectBuildOutputs(
  ctx: PreviewContext,
): Promise<DaemonGitWorktreeHibernateBuildOutputs> {
  if (!ctx.budgetState.canContinue()) {
    ctx.reasons.add('inventory_budget_exhausted');
    return { estimatedBytes: null };
  }
  const pkgDists = await collectPackageSubdirs(ctx, 'dist');
  if (pkgDists.failedReason) {
    ctx.reasons.add(pkgDists.failedReason);
    return { estimatedBytes: null };
  }
  let totalBytes = 0;
  for (const rel of ['dist', ...pkgDists.paths]) {
    if (!ctx.budgetState.canContinue()) {
      ctx.reasons.add('inventory_budget_exhausted');
      return { estimatedBytes: null };
    }
    const abs = path.join(ctx.realPath, rel);
    const stat = await lstatOrNull(abs);
    if (stat === null) continue;
    if (stat === undefined) {
      ctx.reasons.add('inventory_scan_failed');
      return { estimatedBytes: null };
    }
    if (stat.isSymbolicLink()) {
      ctx.reasons.add('build_output_symlink');
      return { estimatedBytes: null };
    }
    if (!stat.isDirectory()) continue;
    if (stat.dev !== ctx.worktreeDev) {
      ctx.reasons.add('worktree_cross_mount');
      return { estimatedBytes: null };
    }
    const [ignored, tracked] = await Promise.all([
      isIgnoredPath(ctx, rel),
      hasTrackedPath(ctx, rel),
    ]);
    if (ignored === 'unknown' || tracked === 'unknown') {
      ctx.reasons.add(
        ignored === 'unknown'
          ? 'git_ignore_status_unknown'
          : 'git_tracked_status_unknown',
      );
      return { estimatedBytes: null };
    }
    if (!ignored || tracked) continue;
    const measured = await measureContainedDirectory(abs, ctx);
    if (!measured.ok) {
      ctx.reasons.add(measured.reason);
      return { estimatedBytes: null };
    }
    totalBytes += measured.bytes;
  }
  return { estimatedBytes: totalBytes };
}

async function inspectSnapshot(
  ctx: PreviewContext,
  meta: Omit<WorktreeSnapshotMeta, 'dirty'>,
  preBlocked: boolean,
): Promise<DaemonGitWorktreeHibernateSnapshot> {
  let required = false;
  let dirty: boolean | null = null;
  let eligible: boolean | null = preBlocked ? false : true;
  let estimatedSourceBytes: number | null = null;

  const markIneligible = (code: string): void => {
    ctx.reasons.add(code);
    if (eligible !== null) eligible = false;
  };

  const workingStatus = await getGitWorkingTreeStatus(ctx.realPath, {
    env: ctx.env,
    lightweight: true,
    countHiddenUntracked: true,
    gitDir: ctx.gitDir,
    workTree: ctx.realPath,
  }).catch(() => null);

  if (!workingStatus) {
    ctx.reasons.add('worktree_status_unknown');
    eligible = null;
  } else if (!workingStatus.hasHead) {
    markIneligible('worktree_head_missing');
  }

  const skipWorktree = new Set<string>();
  let hiddenIndexBit = false;
  let unmergedIndex = false;
  let indexMalformed = false;
  let indexFailed = false;

  if (!ctx.budgetState.canContinue()) {
    ctx.reasons.add('inventory_budget_exhausted');
    if (eligible === true) eligible = null;
  } else {
    const streamed = await streamGitRecords(
      ctx.realPath,
      [
        `--git-dir=${ctx.gitDir}`,
        `--work-tree=${ctx.realPath}`,
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        '-c',
        'advice.sparseIndexExpanded=false',
        'ls-files',
        '--stage',
        '-v',
        '-z',
      ],
      (record) => {
        if (!ctx.budgetState.consume()) return true;
        const text = record.toString('utf8');
        if (text.length < 3 || text[1] !== ' ') {
          indexMalformed = true;
          return true;
        }
        const tag = text[0]!;
        const rest = text.slice(2);
        const tab = rest.indexOf('\t');
        if (tab === -1) {
          indexMalformed = true;
          return true;
        }
        const stage = rest.slice(0, tab).split(' ')[2];
        const relPath = normalizeRel(rest.slice(tab + 1));
        if (stage !== undefined && stage !== '0') unmergedIndex = true;
        if (tag >= 'a' && tag <= 'z') {
          hiddenIndexBit = true;
          return true;
        }
        if (tag === 'S') {
          if (relPath.includes('\uFFFD')) {
            hiddenIndexBit = true;
            return true;
          }
          skipWorktree.add(relPath);
        }
        return false;
      },
      ctx.env,
      {
        signal: ctx.signal,
        timeoutMs: DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
      },
    ).catch(() => null);

    if (ctx.budgetState.exhausted || ctx.budgetState.budget.truncated) {
      ctx.budgetState.exhausted = true;
      ctx.reasons.add('inventory_budget_exhausted');
      if (eligible === true) eligible = null;
    } else if (streamed === null || indexMalformed) {
      indexFailed = true;
      ctx.reasons.add('worktree_status_unknown');
      eligible = null;
    } else {
      if (
        hiddenIndexBit ||
        (skipWorktree.size > 0 &&
          (await hasHiddenIndexBit(ctx.realPath).catch(() => true)))
      ) {
        markIneligible('snapshot_hidden_index_bit');
      }
      if (unmergedIndex) markIneligible('snapshot_unmerged_conflict');
    }
  }

  let statusRaw: string | null = null;
  if (workingStatus && !indexFailed && ctx.budgetState.canContinue()) {
    try {
      const { stdout, stderr } = await runGitCapture(
        ctx.realPath,
        [
          `--git-dir=${ctx.gitDir}`,
          `--work-tree=${ctx.realPath}`,
          '--no-optional-locks',
          ...NO_EXEC_CONFIG,
          'status',
          '--porcelain',
          '--untracked-files=all',
          '--ignored=matching',
          '-z',
        ],
        ctx.env,
        GIT_STATUS_MAX_BUFFER,
      );
      if (stderr.trim().length > 0) {
        ctx.reasons.add('worktree_status_unknown');
        eligible = null;
      } else {
        statusRaw = stdout;
      }
    } catch {
      ctx.reasons.add('worktree_status_unknown');
      eligible = null;
    }
  }

  if (statusRaw !== null && workingStatus) {
    const trackedDirty = new Set<string>();
    const untrackedEntries = new Set<string>();
    const deletedTracked: string[] = [];
    const ignoredNonDisposableFiles = new Set<string>();
    const ignoredNonDisposableDirs = new Set<string>();
    const disposableMatcher: DisposableMatcher = {
      dirs: new Set<string>(),
      files: new Set<string>(),
    };

    const records = statusRaw.split('\0');
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (!record || record.length < 4) continue;
      const x = record[0] ?? ' ';
      const y = record[1] ?? ' ';
      const xy = `${x}${y}`;
      const rawEntry = record.slice(3);
      const rel = normalizeRel(rawEntry);

      if (xy === '!!') {
        if (!rel || rel === WORKTREE_SESSION_FILE) continue;
        if (isProtectedRel(rel)) markIneligible('snapshot_protected_path');
        if (isDisposableIgnoredEntry(rawEntry, ctx.configuredWorktreeRoot)) {
          if (rawEntry.endsWith('/')) {
            disposableMatcher.dirs.add(rel);
          } else {
            const st = await lstatOrNull(path.join(ctx.realPath, rel));
            if (st?.isDirectory()) disposableMatcher.dirs.add(rel);
            else disposableMatcher.files.add(rel);
          }
          continue;
        }
        if (rawEntry.endsWith('/')) {
          for (const sub of disposableSubpathsUnderIgnoredDir(
            rawEntry,
            ctx.configuredWorktreeRoot,
          )) {
            disposableMatcher.dirs.add(sub);
          }
          ignoredNonDisposableDirs.add(rel);
        } else {
          ignoredNonDisposableFiles.add(rel);
        }
        continue;
      }

      if (x === 'U' || y === 'U' || xy === 'AA' || xy === 'DD') {
        markIneligible('snapshot_unmerged_conflict');
      } else if (x !== ' ' && x !== '?' && y !== ' ') {
        markIneligible('snapshot_staged_worktree_mismatch');
      } else if (
        (x === 'M' || x === 'A' || x === 'R' || x === 'C' || x === 'T') &&
        skipWorktree.has(rel)
      ) {
        markIneligible('snapshot_staged_skip_worktree');
      }

      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        const sourceRaw = records[++i] ?? '';
        const sourceRel = normalizeRel(sourceRaw);
        if (rel === WORKTREE_SESSION_FILE) continue;
        if (rel && isProtectedRel(rel))
          markIneligible('snapshot_protected_path');
        if (rel) trackedDirty.add(rel);
        if ((x === 'R' || y === 'R') && sourceRel) {
          if (sourceRel.includes('\uFFFD'))
            markIneligible('snapshot_non_utf8_path');
          if (!isProtectedRel(sourceRel)) deletedTracked.push(sourceRaw);
        }
        continue;
      }

      if (!rel || rel === WORKTREE_SESSION_FILE) continue;
      if (isProtectedRel(rel) && !xy.includes('D')) {
        markIneligible('snapshot_protected_path');
      }
      if (xy === '??') {
        untrackedEntries.add(rel);
      } else if (x === 'D' || y === 'D') {
        if (rel.includes('\uFFFD')) markIneligible('snapshot_non_utf8_path');
        if (!isProtectedRel(rel)) deletedTracked.push(rawEntry);
      } else {
        trackedDirty.add(rel);
      }
    }

    let totalEntries = 0;
    const scannedDirs: Array<{ rel: string; hadChildren: boolean }> = [];
    const nonEmptyDirs = new Set<string>();
    const countEntry = (): boolean => {
      totalEntries += 1;
      if (totalEntries <= DEFAULT_SNAPSHOT_MAX_FILES) return true;
      markIneligible('snapshot_bounds_exceeded');
      return false;
    };

    // Validate the non-excluded worktree tree (parity with
    // planDeltaSnapshotCapture's walkWorktreeTree): git status never reports
    // FIFOs/devices or clean tracked symlinks, so ordinary directories must be
    // walked for non-regular entries and non-UTF-8 symlink targets. Depth is
    // intentionally uncapped like the planner; total entries/time remain
    // bounded by the single shared InventoryBudget.
    try {
      if (!ctx.budgetState.canContinue()) {
        ctx.reasons.add('inventory_budget_exhausted');
        if (eligible === true) eligible = null;
      } else {
        const dirsToValidate: string[] = [''];
        let treeWalkOk = true;
        while (treeWalkOk && dirsToValidate.length > 0) {
          if (!ctx.budgetState.canContinue()) {
            ctx.reasons.add('inventory_budget_exhausted');
            if (eligible === true) eligible = null;
            break;
          }
          const relDir = dirsToValidate.pop()!;
          const fullDir = relDir
            ? path.join(ctx.realPath, relDir)
            : ctx.realPath;
          if (relDir) {
            const realDir = await fs.realpath(fullDir).catch(() => null);
            if (realDir === null) {
              ctx.reasons.add('inventory_scan_failed');
              eligible = null;
              break;
            }
            if (realDir !== fullDir) {
              markIneligible('worktree_symlink_escape');
              break;
            }
          }
          let dirHandle;
          try {
            dirHandle = await fs.opendir(fullDir);
          } catch {
            ctx.reasons.add('inventory_scan_failed');
            eligible = null;
            break;
          }
          const markers = { hasHead: false, hasObjects: false, hasRefs: false };
          let hadChildren = false;
          for await (const child of dirHandle) {
            hadChildren = true;
            if (!ctx.budgetState.consume()) {
              ctx.reasons.add('inventory_budget_exhausted');
              if (eligible === true) eligible = null;
              treeWalkOk = false;
              break;
            }
            if (
              relDir === '' &&
              (child.name === '.git' || child.name === WORKTREE_SESSION_FILE)
            ) {
              continue;
            }
            const rel = relDir ? `${relDir}/${child.name}` : child.name;
            if (isProtectedRel(rel)) {
              markIneligible('snapshot_protected_path');
              continue;
            }
            if (isExcludedByDisposableMatcher(rel, disposableMatcher)) continue;
            if (ignoredNonDisposableDirs.has(rel)) continue;
            const full = path.join(fullDir, child.name);
            const stat = await lstatOrNull(full);
            if (stat === null) continue;
            if (stat === undefined) {
              ctx.reasons.add('inventory_scan_failed');
              eligible = null;
              treeWalkOk = false;
              break;
            }
            if (stat.dev !== ctx.worktreeDev) {
              markIneligible('worktree_cross_mount');
              treeWalkOk = false;
              break;
            }
            if (relDir && trackNestedRepoMarkers(markers, child.name, stat)) {
              markIneligible('nested_repository');
              treeWalkOk = false;
              break;
            }
            if (stat.isDirectory()) {
              dirsToValidate.push(rel);
              continue;
            }
            nonEmptyDirs.add(relDir);
            if (stat.isSymbolicLink()) {
              if (!(await validateSymlinkTargetUtf8(full))) {
                markIneligible('snapshot_non_utf8_path');
              }
            } else if (!stat.isFile()) {
              markIneligible('snapshot_non_regular_entry');
            }
          }
          if (relDir) scannedDirs.push({ rel: relDir, hadChildren });
        }
      }
    } catch {
      ctx.reasons.add('inventory_scan_failed');
      eligible = null;
    }

    const tracked =
      workingStatus.staged + workingStatus.unstaged + workingStatus.conflicted;
    dirty =
      trackedDirty.size > 0 ||
      untrackedEntries.size > 0 ||
      deletedTracked.length > 0 ||
      unmergedIndex ||
      tracked + workingStatus.untracked > 0;
    required =
      dirty ||
      ignoredNonDisposableFiles.size > 0 ||
      ignoredNonDisposableDirs.size > 0;

    if (
      deletedTracked.length > 0 &&
      serializeWorktreeSnapshotMeta({
        ...meta,
        dirty: {
          tracked,
          untracked: workingStatus.untracked,
          deleted: deletedTracked,
        },
      }) === null
    ) {
      markIneligible('snapshot_bounds_exceeded');
    }
    if (
      ctx.reasons.has('nested_repository') ||
      ctx.reasons.has('snapshot_bounds_exceeded')
    ) {
      estimatedSourceBytes = null;
    } else if (!required) {
      estimatedSourceBytes = ctx.budgetState.exhausted ? null : 0;
    } else if (!ctx.budgetState.canContinue()) {
      ctx.reasons.add('inventory_budget_exhausted');
      if (eligible === true) eligible = null;
    } else {
      let totalBytes = 0;
      let scanOk = true;
      const seenInodes = new Set<string>();
      const dirsToWalk = [...ignoredNonDisposableDirs].map((rel) => ({
        rel,
        depth: 0,
      }));
      const candidates = new Set<string>([
        ...trackedDirty,
        ...untrackedEntries,
        ...ignoredNonDisposableFiles,
      ]);

      const inspectEntry = async (
        rel: string,
        depth: number,
      ): Promise<boolean> => {
        if (!ctx.budgetState.consume()) {
          ctx.reasons.add('inventory_budget_exhausted');
          if (eligible === true) eligible = null;
          return false;
        }
        if (isProtectedRel(rel)) {
          markIneligible('snapshot_protected_path');
          return true;
        }
        if (isExcludedByDisposableMatcher(rel, disposableMatcher)) return true;
        const full = path.join(ctx.realPath, rel);
        const stat = await lstatOrNull(full);
        if (stat === null) return true;
        if (stat === undefined) {
          ctx.reasons.add('inventory_scan_failed');
          return false;
        }
        if (stat.dev !== ctx.worktreeDev) {
          markIneligible('worktree_cross_mount');
          return false;
        }
        if (stat.isDirectory()) {
          const nextDepth = depth + 1;
          if (nextDepth > ctx.budgetState.budget.maxDepth) {
            ctx.budgetState.budget.truncated = true;
            ctx.budgetState.exhausted = true;
            ctx.reasons.add('inventory_budget_exhausted');
            if (eligible === true) eligible = null;
            return false;
          }
          dirsToWalk.push({ rel, depth: nextDepth });
          return true;
        }
        nonEmptyDirs.add(path.posix.dirname(rel));
        if (stat.isSymbolicLink()) {
          if (!(await validateSymlinkTargetUtf8(full))) {
            markIneligible('snapshot_non_utf8_path');
          }
          return countEntry();
        }
        if (stat.isFile()) {
          if (!countEntry()) return false;
          const inodeKey = stat.ino > 0 ? `${stat.dev}:${stat.ino}` : '';
          if (!inodeKey || !seenInodes.has(inodeKey)) {
            if (inodeKey) seenInodes.add(inodeKey);
            totalBytes += stat.size;
            if (totalBytes > DEFAULT_SNAPSHOT_MAX_BYTES) {
              markIneligible('snapshot_bounds_exceeded');
              return false;
            }
          }
          return true;
        }
        markIneligible('snapshot_non_regular_entry');
        return false;
      };

      for (const rel of candidates) {
        if (!(await inspectEntry(rel, 0))) {
          scanOk = false;
          break;
        }
      }

      while (scanOk && dirsToWalk.length > 0) {
        if (!ctx.budgetState.canContinue()) {
          ctx.reasons.add('inventory_budget_exhausted');
          if (eligible === true) eligible = null;
          scanOk = false;
          break;
        }
        const current = dirsToWalk.pop()!;
        const fullDir = path.join(ctx.realPath, current.rel);
        if ((await fs.realpath(fullDir).catch(() => null)) !== fullDir) {
          markIneligible('worktree_symlink_escape');
          scanOk = false;
          break;
        }
        let dirHandle;
        try {
          dirHandle = await fs.opendir(fullDir);
        } catch {
          ctx.reasons.add('inventory_scan_failed');
          scanOk = false;
          break;
        }
        const markers = { hasHead: false, hasObjects: false, hasRefs: false };
        let hadChildren = false;
        for await (const child of dirHandle) {
          hadChildren = true;
          const childStat = await lstatOrNull(path.join(fullDir, child.name));
          if (!childStat) {
            ctx.reasons.add('inventory_scan_failed');
            scanOk = false;
            break;
          }
          if (trackNestedRepoMarkers(markers, child.name, childStat)) {
            markIneligible('nested_repository');
            scanOk = false;
            break;
          }
          if (
            !(await inspectEntry(`${current.rel}/${child.name}`, current.depth))
          ) {
            scanOk = false;
            break;
          }
        }
        scannedDirs.push({ rel: current.rel, hadChildren });
      }
      // Walk back from leaves like walkWorktreeTree. An excluded cache can
      // leave an ordinary parent empty, but its own disposable shell vanishes.
      while (scanOk && scannedDirs.length > 0) {
        const { rel, hadChildren } = scannedDirs.pop()!;
        if (!nonEmptyDirs.has(rel)) {
          if (
            hadChildren &&
            (ignoredNonDisposableDirs.has(rel) ||
              isDisposableIgnoredEntry(`${rel}/`, ctx.configuredWorktreeRoot) ||
              disposableSubpathsUnderIgnoredDir(
                `${rel}/`,
                ctx.configuredWorktreeRoot,
              ).length > 0)
          ) {
            continue;
          }
          if (!countEntry()) scanOk = false;
        }
        nonEmptyDirs.add(path.posix.dirname(rel));
      }
      estimatedSourceBytes = scanOk ? totalBytes : null;
    }
  }

  if (ctx.budgetState.exhausted || ctx.budgetState.budget.truncated) {
    if (eligible === true) eligible = null;
    estimatedSourceBytes = null;
  }

  return { required, dirty, eligible, estimatedSourceBytes };
}

async function previewHibernate(options: {
  runtime: WorkspaceRuntime;
  registry: WorkspaceRegistry;
  entries: readonly GitWorktreeEntry[];
  entry: GitWorktreeEntry;
  signal: AbortSignal;
  countLiveSessionsIn: CountLiveSessions;
}): Promise<DaemonGitWorktreeHibernatePreviewResult> {
  const { runtime, registry, entries, entry, signal, countLiveSessionsIn } =
    options;
  const reasons = new Set<string>();
  const budget = new InventoryBudget({
    maxEntries: DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES,
    maxDepth: DEFAULT_STORAGE_INVENTORY_MAX_DEPTH,
    deadlineMs: Date.now() + DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
    now: Date.now,
    signal,
  });
  const budgetState: BudgetState = {
    budget,
    exhausted: false,
    consume() {
      if (!budget.consume()) {
        budget.truncated = true;
        budgetState.exhausted = true;
        return false;
      }
      return true;
    },
    canContinue() {
      if (budgetState.exhausted || budget.truncated || !budget.canContinue()) {
        budget.truncated = true;
        budgetState.exhausted = true;
        return false;
      }
      return true;
    },
  };

  if (!isHibernatePreviewPlatformSupported()) {
    return emptyPreview(entry.path, ['platform_unsupported']);
  }

  if (entry.isMain) reasons.add('worktree_is_main');
  if (entry.bare) reasons.add('worktree_is_bare');
  if (entry.prunable !== undefined) reasons.add('worktree_prunable');
  if (entry.locked !== undefined) reasons.add('worktree_locked');
  if (entry.isMain || entry.bare || entry.prunable !== undefined) {
    return emptyPreview(entry.path, [...reasons]);
  }

  const rootStat = await lstatOrNull(entry.path);
  if (rootStat === null) {
    return emptyPreview(
      entry.path,
      [...reasons, 'worktree_path_missing'],
      'missing',
    );
  }
  if (rootStat === undefined) {
    return emptyPreview(entry.path, [...reasons, 'worktree_path_unknown']);
  }
  if (rootStat.isSymbolicLink()) {
    return emptyPreview(entry.path, [...reasons, 'worktree_symlink_escape']);
  }
  if (!rootStat.isDirectory()) {
    return emptyPreview(entry.path, [...reasons, 'worktree_path_invalid']);
  }
  const realPath = await fs.realpath(entry.path).catch(() => null);
  if (realPath === null) {
    return emptyPreview(entry.path, [...reasons, 'worktree_path_unknown']);
  }
  if (realPath !== entry.path) {
    return emptyPreview(entry.path, [...reasons, 'worktree_symlink_escape']);
  }

  const ownership = await resolveWorktreesOwnership({
    entries: [...entries],
    currentRuntime: runtime,
    workspaceRegistry: registry,
  }).catch(() => null);
  const ownershipInfo = ownership?.get(entry.path);
  if (!ownershipInfo) {
    return emptyPreview(entry.path, [...reasons, 'worktree_ownership_unknown']);
  }
  if (ownershipInfo.isWorkspace) {
    return emptyPreview(entry.path, [...reasons, 'worktree_is_workspace']);
  }
  const canonicalWorkspace = await fs
    .realpath(runtime.workspaceCwd)
    .catch(() => null);
  if (canonicalWorkspace === null) {
    return emptyPreview(entry.path, [
      ...reasons,
      'worktree_workspace_check_unknown',
    ]);
  }
  if (ownershipInfo.ownerWorkspaceCwd !== undefined) {
    const ownerReal = await fs
      .realpath(ownershipInfo.ownerWorkspaceCwd)
      .catch(() => null);
    if (ownerReal === null) {
      return emptyPreview(entry.path, [
        ...reasons,
        'worktree_workspace_check_unknown',
      ]);
    }
    if (ownerReal !== canonicalWorkspace) {
      return emptyPreview(entry.path, [
        ...reasons,
        'worktree_owned_by_workspace',
      ]);
    }
  }
  for (const registered of registry.listAllEntries()) {
    const registeredReal = await fs
      .realpath(registered.workspaceCwd)
      .catch(() => null);
    if (registeredReal === null) {
      return emptyPreview(entry.path, [
        ...reasons,
        'worktree_workspace_check_unknown',
      ]);
    }
    if (contains(realPath, registeredReal)) {
      return emptyPreview(entry.path, [...reasons, 'worktree_is_workspace']);
    }
  }

  const dotGitStat = await lstatOrNull(path.join(realPath, '.git'));
  if (!dotGitStat || dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) {
    return emptyPreview(entry.path, [
      ...reasons,
      'worktree_git_identity_unknown',
    ]);
  }
  if (dotGitStat.dev !== rootStat.dev) {
    return emptyPreview(entry.path, [...reasons, 'worktree_cross_mount']);
  }
  const gitDir = await verifiedWorktreeGitDir(
    runtime,
    canonicalWorkspace,
    realPath,
  );
  if (gitDir === null) {
    return emptyPreview(entry.path, [
      ...reasons,
      'worktree_git_identity_unknown',
    ]);
  }

  const env = runtime.env.effectiveEnv;
  const worktreeDev = rootStat.dev;
  const configuredWorktreeRoot =
    tryReadRuntimeWorktreeRoot(runtime)?.normalized;
  const mountPoints = await mountPointsUnder(realPath);
  if (mountPoints === undefined) {
    return emptyPreview(entry.path, [...reasons, 'worktree_mount_unknown']);
  }
  if (mountPoints.length > 0) {
    return emptyPreview(entry.path, [...reasons, 'worktree_cross_mount']);
  }

  if (
    ownershipInfo.sessionSummary.activeCount > 0 ||
    ownershipInfo.sessionSummary.runningCount > 0
  ) {
    reasons.add('worktree_session_active');
  }
  const liveSessions = await countLiveSessionsIn(
    registry,
    entry.path,
    budgetState.consume,
  );
  if (budgetState.exhausted || budget.truncated) {
    budgetState.exhausted = true;
    reasons.add('inventory_budget_exhausted');
  } else if (liveSessions.sessions > 0) {
    reasons.add('worktree_session_active');
  } else if (liveSessions.unknown > 0) {
    reasons.add('worktree_session_unknown');
  }

  const processProbe = await probeOwnerProcess(realPath, signal);
  if (processProbe === 'present') reasons.add('worktree_process_running');
  else if (processProbe === 'unknown') reasons.add('worktree_process_unknown');

  let hasNestedWorktree = false;
  for (const other of entries) {
    if (other.path === entry.path) continue;
    if (contains(realPath, await realpathOnDiskOrSelfAsync(other.path))) {
      hasNestedWorktree = true;
      break;
    }
  }
  if (!hasNestedWorktree) {
    const nestedDirState = await hasNestedWorktreeDir(
      realPath,
      configuredWorktreeRoot,
      worktreeDev,
    );
    if (nestedDirState === 'present') hasNestedWorktree = true;
    else if (nestedDirState === 'symlink')
      reasons.add('worktree_symlink_escape');
    else if (nestedDirState === 'cross_mount') {
      return emptyPreview(entry.path, [...reasons, 'worktree_cross_mount']);
    } else if (nestedDirState === 'unknown')
      reasons.add('nested_worktree_unknown');
  }
  if (hasNestedWorktree) reasons.add('nested_worktree');

  const probeNested = (
    fn: () => Promise<NestedRepositoryAnswer>,
  ): Promise<NestedRepositoryAnswer> => fn().catch(() => 'unknown' as const);
  const [adminModules, checkoutSubmodules] = await Promise.all([
    probeNested(() =>
      worktreeAdminHoldsModules(runtime.workspaceCwd, entry.path, env),
    ),
    probeNested(() => worktreeHoldsSubmodules(entry.path, env)),
  ]);
  const hasPopulatedSubmodule =
    adminModules === 'present' || checkoutSubmodules === 'present';
  const submoduleUnknown =
    !hasPopulatedSubmodule &&
    (adminModules === 'unknown' || checkoutSubmodules === 'unknown');
  if (hasPopulatedSubmodule) reasons.add('populated_submodule');
  if (submoduleUnknown) reasons.add('submodule_status_unknown');

  const indexLock = await probeExistingGitIndexLock(realPath, {
    knownGitDir: gitDir,
  }).catch(() => ({ lockPath: 'index.lock', stale: false }));
  if (indexLock !== null) reasons.add('worktree_git_locked');

  let operationInProgress = false;
  let operationUnknown = false;
  for (const marker of PENDING_OPERATION_MARKERS) {
    const markerStat = await lstatOrNull(path.join(gitDir, marker));
    if (markerStat === undefined) operationUnknown = true;
    else if (markerStat !== null) operationInProgress = true;
  }
  if (
    !operationInProgress &&
    (await worktreeHasPendingGitOperation(realPath).catch(() => true))
  ) {
    operationInProgress = true;
  }
  if (operationInProgress) reasons.add('worktree_operation_in_progress');
  else if (operationUnknown) reasons.add('worktree_operation_unknown');

  const ctx: PreviewContext = {
    realPath,
    gitDir,
    worktreeDev,
    env,
    configuredWorktreeRoot,
    mountPoints,
    signal,
    budgetState,
    reasons,
  };

  const snapshot = await inspectSnapshot(
    ctx,
    {
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
      createdAt: Date.now(),
      // Reserve a UUID for an unowned checkout. Both commit IDs use the repository's object format.
      sessionId:
        ownershipInfo.sessionSummary.primarySessionId ?? '0'.repeat(36),
      slug: ownershipInfo.slug ?? path.basename(realPath),
      baseCommit: entry.head,
      headCommit: entry.head,
      branch: entry.branch ?? '',
    },
    hasPopulatedSubmodule ||
      submoduleUnknown ||
      hasNestedWorktree ||
      indexLock !== null ||
      operationInProgress ||
      operationUnknown,
  );
  if (
    reasons.has('worktree_cross_mount') ||
    reasons.has('worktree_mount_unknown')
  ) {
    return emptyPreview(entry.path, [...reasons]);
  }
  if (signal.aborted) {
    return emptyPreview(entry.path, [...reasons, 'inventory_budget_exhausted']);
  }

  const buildOutputs = await inspectBuildOutputs(ctx);
  if (
    reasons.has('worktree_cross_mount') ||
    reasons.has('worktree_mount_unknown')
  ) {
    return emptyPreview(entry.path, [...reasons]);
  }
  if (signal.aborted) {
    return emptyPreview(entry.path, [...reasons, 'inventory_budget_exhausted']);
  }

  const depResult = await inspectDependencies(ctx);
  if (
    reasons.has('worktree_cross_mount') ||
    reasons.has('worktree_mount_unknown')
  ) {
    return emptyPreview(entry.path, [...reasons]);
  }

  if (budgetState.exhausted || budget.truncated) {
    reasons.add('inventory_budget_exhausted');
    if (
      depResult.dependencies.present &&
      depResult.dependencies.rootKind === 'directory'
    ) {
      depResult.dependencies.estimatedBytes = null;
    }
  }

  const effectivePm =
    depResult.dependencies.packageManagerDeclared ??
    depResult.dependencies.packageManagerInstalled;
  const isPnpm =
    (effectivePm !== undefined &&
      parsePackageManagerSpec(effectivePm)?.name === 'pnpm') ||
    depResult.lockfileDigest !== undefined;
  const commands: string[] = [];
  if (isPnpm) {
    commands.push(PNPM_INSTALL_COMMAND);
    if (
      depResult.hasBuildScript &&
      buildOutputs.estimatedBytes !== null &&
      buildOutputs.estimatedBytes > 0
    ) {
      commands.push(PNPM_BUILD_COMMAND);
    }
  }

  const estimatedRestoreFreeBytes =
    depResult.dependencies.present &&
    depResult.dependencies.rootKind === 'directory' &&
    depResult.dependencies.estimatedBytes !== null &&
    buildOutputs.estimatedBytes !== null &&
    snapshot.dirty !== null &&
    snapshot.eligible !== null &&
    snapshot.estimatedSourceBytes !== null
      ? depResult.dependencies.estimatedBytes +
        buildOutputs.estimatedBytes +
        (snapshot.required ? snapshot.estimatedSourceBytes : 0)
      : null;

  const restoreRequirements: DaemonGitWorktreeHibernateRestoreRequirements = {
    commands,
    ...(effectivePm !== undefined ? { packageManager: effectivePm } : {}),
    ...(depResult.lockfileDigest !== undefined
      ? { lockfileDigest: depResult.lockfileDigest }
      : {}),
    ...(depResult.nodeVersion !== undefined
      ? { nodeVersion: depResult.nodeVersion }
      : {}),
    estimatedRestoreFreeBytes,
  };

  const reasonList = [...reasons];
  return {
    v: 1,
    path: entry.path,
    eligible: reasonList.length === 0,
    reasons: reasonList,
    dependencies: depResult.dependencies,
    buildOutputs,
    snapshot,
    restoreRequirements,
  };
}

export function registerWorkspaceGitWorktreeHibernatePreviewRoute(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    countLiveSessionsIn: CountLiveSessions;
  },
): void {
  app.post(PREVIEW_PATH, async (req, res) => {
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    const requestedPath = safeBody(req)['path'];
    if (typeof requestedPath !== 'string' || !requestedPath) {
      res.status(400).json({ code: 'invalid_path', error: 'path is required' });
      return;
    }
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      runtime.generationGuard?.assertOpen();
      applyReadHeaders(res);
      const entries = await listGitWorktrees(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
      );
      if (controller.signal.aborted) return;
      runtime.generationGuard?.assertOpen();
      const entry = entries.find((item) => item.path === requestedPath);
      if (!entry) {
        res.status(404).json({
          code: 'worktree_not_found',
          error: 'No worktree of this repository has that path',
        });
        return;
      }
      const report = await previewHibernate({
        runtime,
        registry: deps.workspaceRegistry,
        entries,
        entry,
        signal: controller.signal,
        countLiveSessionsIn: deps.countLiveSessionsIn,
      });
      if (controller.signal.aborted) return;
      runtime.generationGuard?.assertOpen();
      res.status(200).json(report);
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return;
      await sendGitError(
        res,
        error,
        ROUTE_LABEL,
        deps.sendBridgeError,
        runtime.workspaceCwd,
      );
    }
  });
}
