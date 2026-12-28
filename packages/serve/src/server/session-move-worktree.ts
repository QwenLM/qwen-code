/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  GitWorktreeService,
  WORKTREE_SESSION_FILE,
  createWorktreeSessionMarkerExclusive,
  isCollapsedIgnoredDirOnlyDisposable,
  isDisposableIgnoredEntry,
  readWorktreeSessionMarkerStrict,
  readWorktreeSessionMarkerStrictSync,
  worktreeBranchForSlug,
  worktreeHasWork,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  hasNonBuildEntries,
  isBuildCandidate,
} from '@qwen-code/qwen-code-core/services/worktree-status.js';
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
import { isContainedRelative } from '@qwen-code/settings/utils/path-containment.js';
import {
  getConfiguredFilterNames,
  getFilterDisabledConfigArgs,
} from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  InvalidWorktreeRootError,
  parseWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  isWorktreePathInManagedRoots,
  readRuntimeWorktreeRootForRoute,
} from './worktree-root.js';

const execFileAsync = promisify(execFile);

const GIT_NO_EXEC_CONFIG = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'log.showSignature=false',
  '-c',
  'uploadpack.packObjectsHook=',
  '-c',
  'core.alternateRefsCommand=',
] as const;

const GIT_NO_EXEC_DIFF_FLAGS = [
  '--no-ext-diff',
  '--no-textconv',
  '-U3',
  '--src-prefix=a/',
  '--dst-prefix=b/',
] as const;

const WORKSPACE_GIT_ENV_PASSTHROUGH = new Set([
  'git_config_global',
  'git_config_nosystem',
  'git_config_system',
]);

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
  readonly sourceWorkspaceCwd: string;
  readonly sourceBranch: string;
  readonly headCommit: string;
  readonly worktreeRoot?: string;
}

export interface WorktreeMovePlanMigrateSameRepo {
  readonly kind: 'migrate_same_repo';
  readonly relation: 'shared_common_dir' | 'separate_clone';
  readonly sidecar: WorktreeSession;
  readonly sourceWorktreeReal: string;
  readonly sourceWtService: GitWorktreeService;
  readonly sourceWorkspaceCwd: string;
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

export interface WorktreeStateSnapshot {
  readonly head: string;
  readonly branch: string;
  readonly indexDigest: string;
  readonly worktreeDigest: string;
  readonly untrackedDigest: string;
}

export interface StagedWorktreeMove {
  readonly plan: WorktreeMovePlan;
  readonly targetCwd?: string;
  readonly targetWorktreeSession?: WorktreeSession | null;
  readonly targetWorktreePath?: string;
  readonly targetSlug?: string;
  readonly createdTargetBranch?: string;
  readonly sourceSnapshot?: WorktreeStateSnapshot;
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

function workspaceGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    const normalized = key.toLowerCase();
    if (
      normalized.startsWith('git_') &&
      !WORKSPACE_GIT_ENV_PASSTHROUGH.has(normalized)
    ) {
      delete env[key];
    }
  }
  return {
    ...env,
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    LANG: 'C',
  };
}

async function runGitText(
  cwd: string,
  args: readonly string[],
): Promise<string> {
  const env = workspaceGitEnvironment();
  const filterConfig = await getFilterDisabledConfigArgs(cwd, env);
  const { stdout } = await execFileAsync(
    'git',
    [...GIT_NO_EXEC_CONFIG, ...filterConfig, ...args],
    {
      cwd,
      encoding: 'utf8',
      env,
      maxBuffer: GIT_MAX_BUFFER,
    },
  );
  return stdout;
}

async function runGitBuffer(
  cwd: string,
  args: readonly string[],
): Promise<Buffer> {
  const env = workspaceGitEnvironment();
  const filterConfig = await getFilterDisabledConfigArgs(cwd, env);
  const { stdout } = await execFileAsync(
    'git',
    [...GIT_NO_EXEC_CONFIG, ...filterConfig, ...args],
    {
      cwd,
      encoding: 'buffer',
      env,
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
  const env = workspaceGitEnvironment();
  const filterConfig = await getFilterDisabledConfigArgs(cwd, env);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'git',
      [...GIT_NO_EXEC_CONFIG, ...filterConfig, ...args],
      {
        cwd,
        env,
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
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

async function hasActiveTrackedFilter(
  sourceWorktreeReal: string,
  targetRepoTopLevel: string,
  headCommit: string,
  checkTargetAttributes = false,
): Promise<boolean> {
  const env = workspaceGitEnvironment();
  try {
    const names = new Set([
      ...(await getConfiguredFilterNames(sourceWorktreeReal, env)),
      ...(await getConfiguredFilterNames(targetRepoTopLevel, env)),
    ]);
    if (names.size === 0) return false;
    const files = (
      await runGitBuffer(sourceWorktreeReal, [
        'ls-tree',
        '-r',
        '--name-only',
        '-z',
        headCommit,
      ])
    )
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
    if (files.length === 0) return false;
    const input = `${files.join('\0')}\0`;
    const check = async (cwd: string): Promise<boolean> => {
      const tempDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'qwen-move-attrs-'),
      );
      try {
        const indexEnv = {
          ...env,
          GIT_INDEX_FILE: path.join(tempDir, 'index'),
        };
        await execFileAsync(
          'git',
          [...GIT_NO_EXEC_CONFIG, 'read-tree', headCommit],
          { cwd, env: indexEnv, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER },
        );
        const stdout = await new Promise<string>((resolve, reject) => {
          const child = spawn(
            'git',
            [
              ...GIT_NO_EXEC_CONFIG,
              'check-attr',
              '-z',
              '--cached',
              '--stdin',
              'filter',
            ],
            { cwd, env: indexEnv, stdio: ['pipe', 'pipe', 'pipe'] },
          );
          let output = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            output += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
          });
          child.on('error', reject);
          child.on('close', (code) => {
            if (code !== 0) {
              reject(new Error(stderr || `git check-attr exited ${code}`));
              return;
            }
            resolve(output);
          });
          child.stdin.on('error', () => undefined);
          child.stdin.end(input);
        });
        const fields = stdout.split('\0');
        for (let i = 0; i + 2 < fields.length; i += 3) {
          const attr = fields[i + 1];
          const value = fields[i + 2];
          if (
            attr === 'filter' &&
            value !== undefined &&
            value !== 'unspecified' &&
            value !== 'unset' &&
            names.has(value)
          ) {
            return true;
          }
        }
        return false;
      } finally {
        await fs.promises
          .rm(tempDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    };
    if (await check(sourceWorktreeReal)) return true;
    return checkTargetAttributes ? check(targetRepoTopLevel) : false;
  } catch {
    return true;
  }
}

async function getCheckoutConversionConfig(cwd: string): Promise<string> {
  const readRaw = async (key: string) =>
    (await runGitText(cwd, ['config', '--get', key]).catch(() => '')).trim();
  const normalizeBool = (raw: string, fallback: 'true' | 'false') => {
    const value = raw.toLowerCase();
    if (!value) return fallback;
    if (['true', 'yes', 'on', '1'].includes(value)) return 'true';
    if (['false', 'no', 'off', '0'].includes(value)) return 'false';
    return value;
  };
  const [autocrlfRaw, eolRaw, safecrlfRaw, symlinksRaw, attributesFileRaw] =
    await Promise.all([
      readRaw('core.autocrlf'),
      readRaw('core.eol'),
      readRaw('core.safecrlf'),
      readRaw('core.symlinks'),
      readRaw('core.attributesFile'),
    ]);
  const autocrlf =
    autocrlfRaw.toLowerCase() === 'input'
      ? 'input'
      : normalizeBool(autocrlfRaw, 'false');
  const safecrlf =
    safecrlfRaw.toLowerCase() === 'warn'
      ? 'warn'
      : normalizeBool(safecrlfRaw, 'false');
  const eol = eolRaw.toLowerCase() || 'native';
  const symlinks = normalizeBool(symlinksRaw, 'true');
  let infoAttributes = '';
  try {
    const infoPathRaw = (
      await runGitText(cwd, ['rev-parse', '--git-path', 'info/attributes'])
    ).replace(/\r?\n$/, '');
    const infoPath = path.isAbsolute(infoPathRaw)
      ? infoPathRaw
      : path.resolve(cwd, infoPathRaw);
    infoAttributes = (
      await fs.promises.readFile(infoPath).catch(() => Buffer.alloc(0))
    ).toString('base64');
  } catch {
    infoAttributes = 'unreadable';
  }
  return [
    autocrlf,
    eol,
    safecrlf,
    symlinks,
    attributesFileRaw,
    infoAttributes,
  ].join('\0');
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

const DEFAULT_GIT_PROTOCOL_PORTS: Record<string, string> = {
  'ssh:': '22',
  'git:': '9418',
  'http:': '80',
  'https:': '443',
};

function isLocalPathLike(value: string): boolean {
  // A relative remote can be just "mirror.git". Leave tilde expansion
  // to Git and distinguish scp-style host:path from local paths.
  if (!value || value.startsWith('~')) return false;
  return !value.includes(':') || /^([A-Za-z]:[\\/]|[./\\])/.test(value);
}

function normalizeLocalPathKey(rawLocal: string): string | null {
  // Backslashes are literal filename characters on POSIX.
  let localPath = path.sep === '\\' ? rawLocal.replace(/\\/g, '/') : rawLocal;
  let host = '';
  if (path.sep === '\\' && localPath.startsWith('//')) {
    const rest = localPath.slice(2);
    const slash = rest.indexOf('/');
    host = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
    localPath = slash === -1 ? '' : rest.slice(slash);
    if (!localPath) return null;
  }
  if (!localPath.startsWith('/')) {
    if (/^[A-Za-z]:\//.test(localPath)) {
      localPath = `/${localPath}`;
    } else {
      return null;
    }
  }
  const normalized = path.posix.normalize(localPath);
  if (!normalized.startsWith('/')) return null;
  return `file://${host}${normalized}`;
}

export function normalizeGitRemoteUrl(raw: string): string | null {
  if (!raw) return null;
  if (isLocalPathLike(raw) && !raw.includes('://')) {
    return normalizeLocalPathKey(raw);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let protocol: string;
  let username = '';
  let host: string;
  let port: string;
  let pathname: string;
  const scpMatch = /^(?:([^@/\s]+)@)?(\[[^\]]+\]|[^:/\s]+):(.+)$/.exec(trimmed);
  if (scpMatch && !trimmed.includes('://')) {
    protocol = 'ssh:';
    username = scpMatch[1] ?? '';
    host = scpMatch[2]!.toLowerCase();
    port = '22';
    const scpPath = scpMatch[3]!.replace(/^\.\//, '');
    pathname = scpPath.startsWith('/') ? scpPath : `./${scpPath}`;
  } else {
    try {
      const parsed = new URL(trimmed);
      protocol = parsed.protocol.toLowerCase();
      if (protocol === 'file:') {
        let filePath: string;
        try {
          filePath = decodeURIComponent(parsed.pathname);
        } catch {
          return null;
        }
        if (!filePath.startsWith('/')) filePath = `/${filePath}`;
        return `file://${parsed.host.toLowerCase()}${path.posix.normalize(filePath)}`;
      }
      username = parsed.username;
      host = parsed.hostname.toLowerCase();
      port = parsed.port || (DEFAULT_GIT_PROTOCOL_PORTS[protocol] ?? '');
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  }
  const normalizedPath = pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!normalizedPath) return null;
  const userPrefix = username ? `${username}@` : '';
  return `${protocol}//${userPrefix}${host}:${port}${normalizedPath}`;
}

async function getNormalizedOriginUrl(dir: string): Promise<string | null> {
  try {
    const raw = (
      await runGitText(dir, ['remote', 'get-url', 'origin'])
    ).replace(/\r?\n$/, '');
    if (
      isLocalPathLike(raw) &&
      !raw.includes('://') &&
      !path.isAbsolute(raw) &&
      !/^[A-Za-z]:[\\/]/.test(raw)
    ) {
      // Git resolves relative remotes from the checkout root, even when
      // the registered workspace is a subdirectory of that checkout.
      const root = (
        await runGitText(dir, ['rev-parse', '--show-toplevel'])
      ).replace(/\n$/, '');
      if (!path.isAbsolute(root)) return null;
      return normalizeGitRemoteUrl(path.resolve(root, raw));
    }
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
  return rel === '' || isContainedRelative(rel);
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

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function listUntrackedEntries(
  sourceWorktreePath: string,
): Promise<string[]> {
  const raw = await runGitText(sourceWorktreePath, [
    '--no-optional-locks',
    'ls-files',
    '--others',
    '--exclude-standard',
    '--full-name',
    '-z',
  ]);
  return raw
    .split('\0')
    .filter(
      (rel) =>
        rel.length > 0 &&
        rel !== WORKTREE_SESSION_FILE &&
        !WORKTREE_SESSION_TMP_PATTERN.test(rel),
    );
}

async function captureWorktreeStateSnapshot(
  worktreePath: string,
): Promise<WorktreeStateSnapshot> {
  const [head, branch, indexPatch, worktreePatch] = await Promise.all([
    runGitText(worktreePath, ['rev-parse', 'HEAD']),
    runGitText(worktreePath, ['symbolic-ref', '--quiet', 'HEAD'])
      .then((ref) => ref.trim().replace(/^refs\/heads\//, ''))
      .catch(() => ''),
    runGitBuffer(worktreePath, [
      '--no-optional-locks',
      'diff',
      '--cached',
      '--binary',
      ...GIT_NO_EXEC_DIFF_FLAGS,
      'HEAD',
    ]),
    runGitBuffer(worktreePath, [
      '--no-optional-locks',
      'diff',
      '--binary',
      ...GIT_NO_EXEC_DIFF_FLAGS,
    ]),
  ]);
  const untracked = await listUntrackedEntries(worktreePath);
  const untrackedParts: string[] = [];
  for (const rel of [...untracked].sort()) {
    const src = path.join(worktreePath, rel);
    const stat = await fs.promises.lstat(src);
    if (stat.isSymbolicLink()) {
      untrackedParts.push(`${rel}\0L:${await fs.promises.readlink(src)}`);
    } else if (stat.isFile()) {
      untrackedParts.push(
        `${rel}\0F:${stat.mode}:${await hashFileSha256(src)}`,
      );
    } else {
      untrackedParts.push(`${rel}\0D`);
    }
  }
  return {
    head: head.trim(),
    branch: branch.trim(),
    indexDigest: sha256Hex(indexPatch),
    worktreeDigest: sha256Hex(worktreePatch),
    untrackedDigest: sha256Hex(untrackedParts.join('\n')),
  };
}

async function worktreeMatchesSnapshot(
  worktreePath: string,
  snapshot: WorktreeStateSnapshot,
): Promise<boolean> {
  try {
    const current = await captureWorktreeStateSnapshot(worktreePath);
    return (
      current.head === snapshot.head &&
      current.branch === snapshot.branch &&
      current.indexDigest === snapshot.indexDigest &&
      current.worktreeDigest === snapshot.worktreeDigest &&
      current.untrackedDigest === snapshot.untrackedDigest
    );
  } catch {
    return false;
  }
}

function normalizeContainmentPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

async function hasProtectedWorkspaceInside(
  checkoutReal: string,
  protectedWorkspaceCwds?: readonly string[],
): Promise<boolean> {
  if (!protectedWorkspaceCwds || protectedWorkspaceCwds.length === 0) {
    return false;
  }
  const checkout = normalizeContainmentPath(checkoutReal);
  for (const cwd of protectedWorkspaceCwds) {
    const real = await fs.promises.realpath(cwd).catch(() => cwd);
    const candidate = normalizeContainmentPath(real);
    const rel = path.relative(checkout, candidate);
    if (rel === '' || isContainedRelative(rel)) {
      return true;
    }
  }
  return false;
}

async function hasUnmergedWorktreeCommitsAtPath(
  worktreePath: string,
  expectedHead: string,
  branchToDelete?: string,
): Promise<boolean> {
  try {
    const head = (
      await runGitText(worktreePath, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
    if (!head || head !== expectedHead) return true;
    let excludedRef: string | undefined;
    if (branchToDelete) {
      const branchTip = (
        await runGitText(worktreePath, [
          'rev-parse',
          '--verify',
          `refs/heads/${branchToDelete}`,
        ]).catch(() => '')
      ).trim();
      if (branchTip === head) {
        excludedRef = `refs/heads/${branchToDelete}`;
      }
    }
    const refs = (
      await runGitText(worktreePath, [
        'for-each-ref',
        '--contains',
        head,
        '--format=%(refname)',
        'refs/heads',
        'refs/remotes',
        'refs/tags',
      ])
    )
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== excludedRef);
    return refs.length === 0;
  } catch {
    return true;
  }
}

async function hasNestedTrackedDirGitEntry(
  worktreePath: string,
): Promise<boolean> {
  const raw = await runGitText(worktreePath, [
    '--no-optional-locks',
    'ls-files',
    '-z',
  ]);
  const dirs = new Set<string>();
  for (const file of raw.split('\0')) {
    if (!file) continue;
    let dir = path.posix.dirname(file);
    while (dir && dir !== '.') {
      dirs.add(dir);
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const dir of dirs) {
    try {
      await fs.promises.lstat(path.join(worktreePath, dir, '.git'));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return true;
      }
    }
  }
  return false;
}

async function isLinkedWorktreeCheckout(
  worktreeReal: string,
): Promise<boolean> {
  try {
    const [gitDirRaw, commonDirRaw] = await Promise.all([
      runGitText(worktreeReal, ['rev-parse', '--git-dir']),
      runGitText(worktreeReal, ['rev-parse', '--git-common-dir']),
    ]);
    const resolveFromWorktree = (raw: string) => {
      const trimmed = raw.trim();
      return path.isAbsolute(trimmed)
        ? trimmed
        : path.resolve(worktreeReal, trimmed);
    };
    const [realGitDir, realCommonDir] = await Promise.all([
      fs.promises.realpath(resolveFromWorktree(gitDirRaw)),
      fs.promises.realpath(resolveFromWorktree(commonDirRaw)),
    ]);
    return realGitDir !== realCommonDir;
  } catch {
    return false;
  }
}

async function isLockedOrContainsWorktrees(
  worktreePath: string,
  worktreeRoot?: string,
): Promise<boolean> {
  const sourceReal = await fs.promises
    .realpath(worktreePath)
    .catch(() => worktreePath);
  const listRaw = await runGitText(worktreePath, [
    'worktree',
    'list',
    '--porcelain',
    '-z',
  ]);
  let foundSource = false;
  for (const record of listRaw.split('\0\0')) {
    const [location, ...fields] = record.split('\0');
    if (!location?.startsWith('worktree ')) continue;
    const wtPath = location.slice('worktree '.length);
    const real = await fs.promises
      .realpath(wtPath)
      .catch(() => path.resolve(wtPath));
    if (real === sourceReal) {
      foundSource = true;
      if (
        fields.some(
          (field) => field === 'locked' || field.startsWith('locked '),
        )
      ) {
        return true;
      }
    } else if (isWithinRoot(real, sourceReal)) {
      return true;
    }
  }
  if (!foundSource) return true;

  const containerRelPaths = new Set<string>(['.qwen/worktrees']);
  if (worktreeRoot) {
    const normalized = worktreeRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (
      normalized &&
      !normalized.startsWith('/') &&
      !/^[A-Za-z]:/.test(normalized) &&
      !normalized.split('/').includes('..')
    ) {
      containerRelPaths.add(normalized);
    }
  }
  let scanned = 0;
  const scanContainer = async (
    dir: string,
    depth: number,
  ): Promise<boolean> => {
    if (depth > 8) return true;
    const entries = await fs.promises
      .readdir(dir, { withFileTypes: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error?.code === 'ENOENT') return [];
        throw error;
      });
    for (const entry of entries) {
      scanned += 1;
      if (scanned > 2000) return true;
      if (entry.name === '.git' || entry.name === WORKTREE_SESSION_FILE) {
        return true;
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const childPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (
          fs.existsSync(path.join(childPath, '.git')) ||
          fs.existsSync(path.join(childPath, WORKTREE_SESSION_FILE))
        ) {
          return true;
        }
        continue;
      }
      if (await scanContainer(childPath, depth + 1)) return true;
    }
    return false;
  };
  for (const relDir of containerRelPaths) {
    if (await scanContainer(path.join(worktreePath, relDir), 0)) {
      return true;
    }
  }
  return false;
}

// A lock can be acquired even after the final probe. Respect Git's refusal
// instead of unlinking a checkout that remains registered as locked.
async function removeWorktreeForMove(
  service: GitWorktreeService,
  checkout: string,
  options?: { force?: boolean },
) {
  return service
    .removeWorktree(checkout, undefined, {
      allowFilesystemFallback: false,
      ...(options?.force === false ? { force: false } : {}),
    })
    .catch((error) => ({ success: false, error: String(error) }));
}

async function deleteLocalBranchIfAt(
  cwd: string,
  branch: string,
  expectedSha: string,
): Promise<void> {
  if (!branch || !expectedSha) return;
  await runGitText(cwd, [
    'update-ref',
    '-d',
    `refs/heads/${branch}`,
    expectedSha,
  ]).catch(() => undefined);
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
  const raw = await runGitText(repoTop, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '-z',
  ]);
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

async function hasUncarriedIgnoredEntriesUnderDeletedDirectories(
  worktreePath: string,
  worktreeRoot?: string,
): Promise<boolean> {
  const deletedDirs = await listDeletedToDirectory(worktreePath);
  if (deletedDirs.length === 0) return false;
  const raw = await runGitText(worktreePath, [
    '--literal-pathspecs',
    '--no-optional-locks',
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--full-name',
    '-z',
    '--',
    ...deletedDirs,
  ]);
  const buildCandidates: string[] = [];
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    if (
      entry === WORKTREE_SESSION_FILE ||
      WORKTREE_SESSION_TMP_PATTERN.test(entry)
    ) {
      continue;
    }
    if (await isSymlinkEntryAt(worktreePath, entry)) return true;
    if (isBuildCandidate(entry)) {
      buildCandidates.push(entry);
      continue;
    }
    if (isDisposableIgnoredEntry(entry, worktreeRoot)) continue;
    const segments = entry.split('/');
    let disposableAncestor = false;
    for (let i = 1; i < segments.length; i++) {
      const dir = segments.slice(0, i).join('/');
      if (isDisposableIgnoredEntry(`${dir}/`, worktreeRoot)) {
        disposableAncestor = true;
        break;
      }
    }
    if (disposableAncestor) continue;
    return true;
  }
  return hasNonBuildEntries(
    worktreePath,
    buildCandidates,
    'reaper',
    workspaceGitEnvironment(),
  );
}

async function isSymlinkEntryAt(
  worktreePath: string,
  relativePath: string,
): Promise<boolean> {
  try {
    return (
      await fs.promises.lstat(path.join(worktreePath, relativePath))
    ).isSymbolicLink();
  } catch {
    return false;
  }
}

async function hasWorkspaceGitIgnoredEntries(
  worktreePath: string,
  worktreeRoot?: string,
): Promise<boolean> {
  const env = workspaceGitEnvironment();
  const filterConfig = await getFilterDisabledConfigArgs(worktreePath, env);
  const { stdout, stderr } = await execFileAsync(
    'git',
    [
      ...GIT_NO_EXEC_CONFIG,
      ...filterConfig,
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignored=matching',
      '-z',
    ],
    {
      cwd: worktreePath,
      encoding: 'utf8',
      env,
      maxBuffer: GIT_MAX_BUFFER,
    },
  );
  if (stderr.trim().length > 0) return true;
  const buildCandidates: string[] = [];
  const records = stdout.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length === 0) continue;
    const status = record.slice(0, 2);
    if (status.startsWith('R') || status.startsWith('C')) i++;
    if (status !== '!!') continue;
    const entry = record.slice(3);
    if (
      entry === WORKTREE_SESSION_FILE ||
      WORKTREE_SESSION_TMP_PATTERN.test(entry)
    ) {
      continue;
    }
    if (await isSymlinkEntryAt(worktreePath, entry)) return true;
    if (isBuildCandidate(entry)) {
      buildCandidates.push(entry);
      continue;
    }
    if (isDisposableIgnoredEntry(entry, worktreeRoot)) continue;
    if (
      await isCollapsedIgnoredDirOnlyDisposable(
        worktreePath,
        entry,
        (rel) => isSymlinkEntryAt(worktreePath, rel),
        worktreeRoot,
        { waiveSymlinks: false },
      )
    ) {
      continue;
    }
    return true;
  }
  return hasNonBuildEntries(worktreePath, buildCandidates, 'reaper', env);
}

async function hasIntentToAddEntries(worktreePath: string): Promise<boolean> {
  const raw = await runGitText(worktreePath, [
    '--no-optional-locks',
    'status',
    '--porcelain=v2',
    '-z',
  ]);
  for (const record of raw.split('\0')) {
    if (record.startsWith('1 .A ')) return true;
  }
  return false;
}

async function hasUncarriedWorktreeState(
  worktreePath: string,
  worktreeRoot?: string,
): Promise<boolean> {
  const [
    hasCoreWork,
    hasWorkspaceIgnored,
    hasHiddenIgnored,
    hasIntentToAdd,
    hasNestedGitEntry,
  ] = await Promise.all([
    worktreeHasWork(worktreePath, undefined, {
      ...(worktreeRoot ? { worktreeRoot } : {}),
      uncarriedOnly: true,
    }),
    hasWorkspaceGitIgnoredEntries(worktreePath, worktreeRoot),
    hasUncarriedIgnoredEntriesUnderDeletedDirectories(
      worktreePath,
      worktreeRoot,
    ),
    hasIntentToAddEntries(worktreePath),
    hasNestedTrackedDirGitEntry(worktreePath),
  ]);
  return (
    hasCoreWork ||
    hasWorkspaceIgnored ||
    hasHiddenIgnored ||
    hasIntentToAdd ||
    hasNestedGitEntry
  );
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
    ...GIT_NO_EXEC_DIFF_FLAGS,
    'HEAD',
  ]);
  if (stagedPatch.length > 0) {
    await runGitWithStdin(
      targetWorktreePath,
      ['apply', '-p1', '--index', '--whitespace=nowarn'],
      stagedPatch,
    );
  }
  const unstagedPatch = await runGitBuffer(sourceWorktreePath, [
    '--no-optional-locks',
    'diff',
    '--binary',
    ...GIT_NO_EXEC_DIFF_FLAGS,
  ]);
  if (unstagedPatch.length > 0) {
    await runGitWithStdin(
      targetWorktreePath,
      ['apply', '-p1', '--whitespace=nowarn'],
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

  const untrackedFiles = await listUntrackedEntries(sourceWorktreePath);
  for (const rel of untrackedFiles) {
    await copyOverlayEntryContained(
      sourceWorktreePath,
      targetWorktreePath,
      realTargetTop,
      rel,
    );
  }

  const readChangedPaths = async (cwd: string, staged: boolean) => {
    const raw = await runGitText(cwd, [
      '--no-optional-locks',
      'diff',
      ...(staged ? ['--cached'] : []),
      '--name-only',
      '-z',
      ...GIT_NO_EXEC_DIFF_FLAGS,
      ...(staged ? ['HEAD'] : []),
    ]);
    return raw.split('\0').filter(Boolean).sort().join('\0');
  };
  const targetUntracked = (await listUntrackedEntries(targetWorktreePath))
    .sort()
    .join('\0');
  const [stagedSrc, stagedDst, unstagedSrc, unstagedDst] = await Promise.all([
    readChangedPaths(sourceWorktreePath, true),
    readChangedPaths(targetWorktreePath, true),
    readChangedPaths(sourceWorktreePath, false),
    readChangedPaths(targetWorktreePath, false),
  ]);
  if (
    stagedSrc !== stagedDst ||
    unstagedSrc !== unstagedDst ||
    [...untrackedFiles].sort().join('\0') !== targetUntracked
  ) {
    throw new Error('Target worktree changes do not match source after carry');
  }
}

function allocateAvailableSlug(
  preferredSlug: string,
  targetWtService: GitWorktreeService,
): string {
  const baseSlug =
    GitWorktreeService.validateUserWorktreeSlug(preferredSlug, {
      allowPrBackedShape: true,
    }) === null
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
      ? {
          baseCommit: sidecar.worktreeBase || sidecar.originalHeadCommit,
        }
      : {}),
    ...(sidecar.originalBranch ? { baseBranch: sidecar.originalBranch } : {}),
    ...(sidecar.dependsOnSessionIds
      ? { dependsOnSessionIds: sidecar.dependsOnSessionIds }
      : {}),
  };
}

interface PreflightWorktreeSessionMoveParams {
  sessionId: string;
  persistedSessionId: string;
  source: SessionService;
  target: SessionService;
  sourceRuntime?: WorkspaceRuntime;
  targetRuntime?: WorkspaceRuntime;
  onWarning?: (message: string) => void;
}

export async function preflightWorktreeSessionMove(
  params: PreflightWorktreeSessionMoveParams,
): Promise<WorktreeMovePlan> {
  try {
    return await preflightWorktreeSessionMoveUnchecked(params);
  } catch (error) {
    if (
      error instanceof SessionMoveError ||
      error instanceof InvalidWorktreeRootError
    ) {
      throw error;
    }
    params.onWarning?.(
      `moveSession: worktree preflight failed for ${params.sessionId}: ${error}`,
    );
    throw new SessionMoveError(params.sessionId, 'worktree_conflict');
  }
}

async function preflightWorktreeSessionMoveUnchecked(
  params: PreflightWorktreeSessionMoveParams,
): Promise<WorktreeMovePlan> {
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
  const sourceWorkspaceCwd =
    sourceRuntime?.workspaceCwd ?? source.getProjectRoot();
  const sourceWorkspaceReal = await fs.promises
    .realpath(sourceWorkspaceCwd)
    .catch(() => path.resolve(sourceWorkspaceCwd));
  if (sidecar.workspaceCwd !== undefined) {
    const sidecarWorkspaceReal = await fs.promises
      .realpath(sidecar.workspaceCwd)
      .catch(() => null);
    if (sidecarWorkspaceReal !== sourceWorkspaceReal) {
      throw new SessionMoveError(sessionId, 'worktree_conflict');
    }
  }
  if (
    sidecar.worktreeRemoved !== undefined ||
    !fs.existsSync(sidecar.worktreePath)
  ) {
    return { kind: 'detach_missing' };
  }

  const sourceWorktreeReal = await fs.promises
    .realpath(sidecar.worktreePath)
    .catch(() => sidecar.worktreePath);

  const parsedSourceWorktreeRoot = sourceRuntime
    ? readRuntimeWorktreeRootForRoute(sourceRuntime)
    : parseWorktreeRoot(undefined);
  const workspaceRoots = [sourceWorkspaceReal];
  const sourceRepoTop = await new GitWorktreeService(sourceWorkspaceReal)
    .getRepoTopLevel()
    .catch(() => null);
  if (sourceRepoTop) {
    const realRepoTop = await fs.promises
      .realpath(sourceRepoTop)
      .catch(() => sourceRepoTop);
    if (!workspaceRoots.includes(realRepoTop)) {
      workspaceRoots.push(realRepoTop);
    }
  }
  const originalCwdReal = await fs.promises
    .realpath(sidecar.originalCwd)
    .catch(() => null);
  if (!originalCwdReal || !workspaceRoots.includes(originalCwdReal)) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }
  const containedInManagedRoot =
    isWorktreePathInManagedRoots(
      sourceWorktreeReal,
      workspaceRoots,
      parsedSourceWorktreeRoot,
    ) ||
    isWorktreePathInManagedRoots(
      sourceWorktreeReal,
      workspaceRoots,
      parseWorktreeRoot(undefined),
    );
  if (
    !containedInManagedRoot ||
    !(await isLinkedWorktreeCheckout(sourceWorktreeReal))
  ) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }

  const marker = await readWorktreeSessionMarkerStrict(sourceWorktreeReal);
  // Preserved checkouts intentionally lose their marker. Even a legacy
  // sidecar cannot authorize removing such a checkout on a subsequent move.
  if (marker.state !== 'valid') {
    throw new SessionMoveError(sessionId, 'worktree_occupied');
  }
  const markerOwner = normalizeSessionIdForLookup(marker.sessionId);
  if (
    markerOwner !== normalizeSessionIdForLookup(persistedSessionId) &&
    markerOwner !== normalizeSessionIdForLookup(sessionId)
  ) {
    throw new SessionMoveError(sessionId, 'worktree_occupied');
  }

  const sourceWorktreeRoot = sourceRuntime
    ? parsedSourceWorktreeRoot.normalized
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
  const targetWorkspaceReal = await fs.promises
    .realpath(targetWorkspaceCwd)
    .catch(() => path.resolve(targetWorkspaceCwd));
  if (isWithinRoot(targetWorkspaceReal, sourceWorktreeReal)) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }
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
      sourceWorkspaceCwd,
      sourceBranch: branchInfo.branch,
      headCommit: branchInfo.headCommit,
      ...(sourceWorktreeRoot ? { worktreeRoot: sourceWorktreeRoot } : {}),
    };
  }
  if (relation === 'separate_clone' && branchInfo.branch.startsWith('-')) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }

  // Same-repo migration carries tracked and untracked changes into the new
  // worktree and removes the source checkout. Refuse when the source holds
  // state that carry cannot represent (ignored files, hidden index bits,
  // paused git operations, populated gitlinks) so removal cannot lose it.
  const uncarried = await hasUncarriedWorktreeState(
    sourceWorktreeReal,
    sourceWorktreeRoot,
  ).catch(() => true);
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

  // Executing repository-configured clean/smudge filters is both unsafe and
  // required to reproduce filtered working-tree content; fail closed instead
  // of silently materializing raw blobs in the target checkout.
  if (
    await hasActiveTrackedFilter(
      sourceWorktreeReal,
      targetRepoTopLevel,
      branchInfo.headCommit,
    )
  ) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }
  if (
    (await getCheckoutConversionConfig(sourceWorktreeReal)) !==
    (await getCheckoutConversionConfig(targetWorkspaceReal))
  ) {
    throw new SessionMoveError(sessionId, 'worktree_conflict');
  }

  return {
    kind: 'migrate_same_repo',
    relation,
    sidecar,
    sourceWorktreeReal,
    sourceWtService,
    sourceWorkspaceCwd,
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
  onWarning?: (message: string) => void;
}): Promise<WorktreeMoveSessionEntry[]> {
  const { sessions, source, target, sourceRuntime, targetRuntime, onWarning } =
    params;
  const entries: WorktreeMoveSessionEntry[] = [];
  for (const session of sessions) {
    const plan = await preflightWorktreeSessionMove({
      sessionId: session.sessionId,
      persistedSessionId: session.persistedSessionId,
      source,
      target,
      sourceRuntime,
      targetRuntime,
      onWarning,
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
  onWarning?: (message: string) => void;
}): Promise<{
  staged: StagedWorktreeMoveEntry[];
  relocations: Map<
    string,
    { cwd: string; worktreeSession: WorktreeSession | null }
  >;
}> {
  const { entries, target, source, onWarning } = params;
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
        onWarning,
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
        let targetCwd = relative
          ? path.join(mapping.target, relative)
          : mapping.target;
        try {
          const stat = await fs.promises.stat(targetCwd).catch(() => null);
          if (!stat?.isDirectory()) {
            if (stat) {
              targetCwd = mapping.target;
            } else {
              await fs.promises.mkdir(targetCwd, { recursive: true });
            }
          }
        } catch {
          targetCwd = mapping.target;
        }
        relocations.set(entry.persistedSessionId, {
          cwd: targetCwd,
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
  protectedWorkspaceCwds?: readonly string[];
  onWarning?: (message: string) => void;
}): Promise<WorktreeMoveFinalResult> {
  const { staged, rootSessionId, target, protectedWorkspaceCwds, onWarning } =
    params;
  let rootResult: WorktreeMoveFinalResult | undefined;
  let firstPreservedPath: string | undefined;
  for (const entry of staged) {
    const result = await finalizeWorktreeSessionMove({
      staged: entry.staged,
      persistedSessionId: entry.persistedSessionId,
      target,
      protectedWorkspaceCwds,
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

interface StageWorktreeSessionMoveParams {
  sessionId: string;
  persistedSessionId: string;
  plan: WorktreeMovePlan;
  onWarning?: (message: string) => void;
}

export async function stageWorktreeSessionMove(
  params: StageWorktreeSessionMoveParams,
): Promise<StagedWorktreeMove> {
  try {
    return await stageWorktreeSessionMoveUnchecked(params);
  } catch (error) {
    if (
      error instanceof SessionMoveError ||
      error instanceof InvalidWorktreeRootError
    ) {
      throw error;
    }
    params.onWarning?.(
      `moveSession: worktree staging failed for ${params.persistedSessionId}: ${error}`,
    );
    throw new SessionMoveError(params.sessionId, 'worktree_conflict');
  }
}

async function stageWorktreeSessionMoveUnchecked(
  params: StageWorktreeSessionMoveParams,
): Promise<StagedWorktreeMove> {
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
    let sourceSnapshot: WorktreeStateSnapshot;
    try {
      sourceSnapshot = await captureWorktreeStateSnapshot(
        plan.sourceWorktreeReal,
      );
    } catch {
      throw new SessionMoveError(sessionId, 'worktree_conflict');
    }
    if (
      sourceSnapshot.head !== plan.headCommit ||
      sourceSnapshot.branch !== plan.sourceBranch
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
    if (
      await hasActiveTrackedFilter(
        plan.sourceWorktreeReal,
        plan.targetRepoTopLevel,
        plan.headCommit,
        true,
      )
    ) {
      throw new SessionMoveError(sessionId, 'worktree_conflict');
    }

    const createResult = await plan.targetWtService.createUserWorktree(
      targetSlug,
      plan.headCommit,
      {
        detached: true,
        carryDirtyState: false,
        safeGitExecution: true,
        prBacked: /^pr-[1-9]\d{0,8}$/.test(targetSlug),
      },
    );
    if (!createResult.success || !createResult.worktree) {
      if (createResult.code === 'invalid_worktree_root') {
        throw new InvalidWorktreeRootError(
          createResult.error ?? 'Invalid worktree root',
        );
      }
      throw new SessionMoveError(
        sessionId,
        createResult.code === 'worktree_merge_in_progress'
          ? 'worktree_conflict'
          : 'worktree',
      );
    }
    targetWorktreePath = createResult.worktree.path;

    try {
      await carryDirtyStateAcrossRepos(
        plan.sourceWorktreeReal,
        targetWorktreePath,
      );
    } catch {
      throw new SessionMoveError(sessionId, 'worktree_conflict');
    }
    if (
      !(await worktreeMatchesSnapshot(plan.sourceWorktreeReal, sourceSnapshot))
    ) {
      throw new SessionMoveError(sessionId, 'worktree_conflict');
    }

    let recordedBranch = '';
    if (plan.relation === 'shared_common_dir') {
      // The target starts detached; the branch is attached and recorded only
      // after finalize's source checks pass.
      recordedBranch = '';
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
        plan.sidecar.worktreeBase ||
        plan.sidecar.originalHeadCommit ||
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
      sourceSnapshot,
    };
  } catch (error) {
    await rollbackWorktreeSessionMove({
      plan,
      targetWorktreePath,
      createdTargetBranch,
    });
    throw error;
  }
}

export async function rollbackWorktreeSessionMove(
  staged: StagedWorktreeMove,
): Promise<void> {
  if (staged.plan.kind !== 'migrate_same_repo') return;
  if (!staged.targetWorktreePath) return;
  const removal = await removeWorktreeForMove(
    staged.plan.targetWtService,
    staged.targetWorktreePath,
  );
  if (removal.success && staged.createdTargetBranch) {
    await deleteLocalBranchIfAt(
      staged.plan.targetRepoTopLevel,
      staged.createdTargetBranch,
      staged.plan.headCommit,
    );
  }
}

export async function finalizeWorktreeSessionMove(params: {
  staged: StagedWorktreeMove;
  persistedSessionId: string;
  target: SessionService;
  protectedWorkspaceCwds?: readonly string[];
  onWarning?: (message: string) => void;
}): Promise<WorktreeMoveFinalResult> {
  const {
    staged,
    persistedSessionId,
    target,
    protectedWorkspaceCwds,
    onWarning,
  } = params;
  const { plan } = staged;
  if (plan.kind === 'none') {
    return {};
  }
  if (plan.kind === 'detach_missing') {
    return { worktreeOutcome: 'detached_missing_source' };
  }
  const stillOwned = () => {
    const marker = readWorktreeSessionMarkerStrictSync(plan.sourceWorktreeReal);
    return (
      marker.state === 'valid' &&
      normalizeSessionIdForLookup(marker.sessionId) ===
        normalizeSessionIdForLookup(persistedSessionId)
    );
  };
  const releaseSourceMarker = async () => {
    if (!stillOwned()) return;
    await fs.promises
      .unlink(path.join(plan.sourceWorktreeReal, WORKTREE_SESSION_FILE))
      .catch(() => undefined);
  };
  const cleanBeforeRemoval = async (
    snapshot: WorktreeStateSnapshot | undefined,
  ): Promise<boolean> => {
    if (!snapshot) return false;
    try {
      if (
        await isLockedOrContainsWorktrees(
          plan.sourceWorktreeReal,
          plan.worktreeRoot,
        )
      ) {
        return false;
      }
      if (
        await hasUncarriedWorktreeState(
          plan.sourceWorktreeReal,
          plan.worktreeRoot,
        )
      ) {
        return false;
      }
      const current = await captureWorktreeStateSnapshot(
        plan.sourceWorktreeReal,
      );
      return (
        current.head === snapshot.head &&
        current.indexDigest === snapshot.indexDigest &&
        current.worktreeDigest === snapshot.worktreeDigest &&
        current.untrackedDigest === snapshot.untrackedDigest &&
        !(
          plan.kind === 'migrate_same_repo' &&
          plan.relation !== 'shared_common_dir' &&
          current.branch !== snapshot.branch
        )
      );
    } catch {
      return false;
    }
  };
  if (plan.kind === 'detach_cross_repo') {
    const branchToDelete =
      plan.sourceBranch &&
      plan.sourceBranch === worktreeBranchForSlug(plan.sidecar.slug)
        ? plan.sourceBranch
        : undefined;
    const protectedCheckout = await hasProtectedWorkspaceInside(
      plan.sourceWorktreeReal,
      protectedWorkspaceCwds,
    );
    let clean = false;
    try {
      const [
        hasWork,
        hasWorkspaceIgnored,
        hasCommits,
        hasNested,
        hasNestedTrackedGit,
      ] = await Promise.all([
        worktreeHasWork(plan.sourceWorktreeReal, undefined, {
          ...(plan.worktreeRoot ? { worktreeRoot: plan.worktreeRoot } : {}),
          waiveSymlinks: false,
        }),
        hasWorkspaceGitIgnoredEntries(
          plan.sourceWorktreeReal,
          plan.worktreeRoot,
        ),
        hasUnmergedWorktreeCommitsAtPath(
          plan.sourceWorktreeReal,
          plan.headCommit,
          branchToDelete,
        ),
        isLockedOrContainsWorktrees(plan.sourceWorktreeReal, plan.worktreeRoot),
        hasNestedTrackedDirGitEntry(plan.sourceWorktreeReal),
      ]);
      clean =
        !hasWork &&
        !hasWorkspaceIgnored &&
        !hasCommits &&
        !hasNested &&
        !hasNestedTrackedGit;
    } catch (error) {
      onWarning?.(
        `moveSession: failed to inspect source worktree "${plan.sourceWorktreeReal}" for ${persistedSessionId}: ${error}`,
      );
    }
    if (clean && !protectedCheckout && stillOwned()) {
      const removal = await removeWorktreeForMove(
        plan.sourceWtService,
        plan.sourceWorktreeReal,
        { force: false },
      );
      if (removal.success) {
        if (
          plan.sourceBranch &&
          plan.sourceBranch === worktreeBranchForSlug(plan.sidecar.slug)
        ) {
          await deleteLocalBranchIfAt(
            plan.sourceWorkspaceCwd,
            plan.sourceBranch,
            plan.headCommit,
          );
        }
        return { worktreeOutcome: 'detached_cleaned_source' };
      }
      onWarning?.(
        `moveSession: failed to remove source worktree "${plan.sourceWorktreeReal}" for ${persistedSessionId}: ${removal.error ?? 'unknown error'}`,
      );
    }
    await releaseSourceMarker();
    return {
      worktreeOutcome: 'detached_kept_source',
      preservedWorktreePath: plan.sourceWorktreeReal,
    };
  }

  let effectiveSidecar = staged.targetWorktreeSession!;
  const targetWorktreePath = staged.targetWorktreePath!;

  const shouldPreserveSource = async (): Promise<boolean> => {
    if (
      await hasProtectedWorkspaceInside(
        plan.sourceWorktreeReal,
        protectedWorkspaceCwds,
      )
    ) {
      return true;
    }
    if (
      !staged.sourceSnapshot ||
      !(await worktreeMatchesSnapshot(
        plan.sourceWorktreeReal,
        staged.sourceSnapshot,
      ))
    ) {
      return true;
    }
    try {
      if (
        await isLockedOrContainsWorktrees(
          plan.sourceWorktreeReal,
          plan.worktreeRoot,
        )
      ) {
        return true;
      }
      return await hasUncarriedWorktreeState(
        plan.sourceWorktreeReal,
        plan.worktreeRoot,
      );
    } catch {
      return true;
    }
  };

  if ((await shouldPreserveSource()) || !stillOwned()) {
    await releaseSourceMarker();
    if (plan.relation === 'shared_common_dir') {
      effectiveSidecar = { ...effectiveSidecar, worktreeBranch: '' };
      await writeWorktreeSession(
        target.getWorktreeSessionPath(persistedSessionId),
        effectiveSidecar,
      ).catch((error) => {
        onWarning?.(
          `moveSession: failed to update preserved worktree sidecar for ${persistedSessionId}: ${error}`,
        );
      });
    }
    return {
      worktree: toDaemonWorktreeInfo(effectiveSidecar),
      worktreeOutcome: 'migrated',
      preservedWorktreePath: plan.sourceWorktreeReal,
    };
  }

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
    effectiveSidecar = {
      ...effectiveSidecar,
      worktreeBranch: attached ? plan.sourceBranch : '',
    };
    await writeWorktreeSession(
      target.getWorktreeSessionPath(persistedSessionId),
      effectiveSidecar,
    ).catch((error) => {
      onWarning?.(
        `moveSession: failed to update worktree sidecar for ${persistedSessionId}: ${error}`,
      );
    });
  }

  const unchangedBeforeRemoval = await cleanBeforeRemoval(
    staged.sourceSnapshot,
  );
  if (!stillOwned() || !unchangedBeforeRemoval) {
    onWarning?.(
      `moveSession: source worktree "${plan.sourceWorktreeReal}" changed before removal for ${persistedSessionId}; keeping it`,
    );
    await releaseSourceMarker();
    return {
      worktree: toDaemonWorktreeInfo(effectiveSidecar),
      worktreeOutcome: 'migrated',
      preservedWorktreePath: plan.sourceWorktreeReal,
    };
  }
  const removal = await removeWorktreeForMove(
    plan.sourceWtService,
    plan.sourceWorktreeReal,
  );
  if (!removal.success) {
    onWarning?.(
      `moveSession: failed to remove source worktree "${plan.sourceWorktreeReal}" for ${persistedSessionId}: ${removal.error ?? 'unknown error'}`,
    );
    await releaseSourceMarker();
    return {
      worktree: toDaemonWorktreeInfo(effectiveSidecar),
      worktreeOutcome: 'migrated',
      preservedWorktreePath: plan.sourceWorktreeReal,
    };
  }
  if (
    plan.relation === 'separate_clone' &&
    plan.sourceBranch &&
    staged.createdTargetBranch === plan.sourceBranch &&
    plan.sourceBranch === worktreeBranchForSlug(plan.sidecar.slug)
  ) {
    await deleteLocalBranchIfAt(
      plan.sourceWorkspaceCwd,
      plan.sourceBranch,
      plan.headCommit,
    );
  }

  return {
    worktree: toDaemonWorktreeInfo(effectiveSidecar),
    worktreeOutcome: 'migrated',
  };
}
