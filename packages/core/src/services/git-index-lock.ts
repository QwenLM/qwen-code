/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import nodeFs, { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { SimpleGitOptions } from 'simple-git';
import { isNodeError } from '../utils/errors.js';
import { gitEnv } from '../utils/git-branches.js';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import { loadSimpleGit } from '../utils/load-simple-git.js';

const execFileAsync = promisify(execFile);

export const WORKTREE_GIT_LOCKED_CODE = 'worktree_git_locked';
export const DEFAULT_STALE_LOCK_AGE_MS = 5 * 60 * 1000;
export const MAX_TEMP_INDEX_COPY_BYTES = 64 * 1024 * 1024;

const PROBE_TIMEOUT_MS = 2_000;
const GIT_RESOLVE_TIMEOUT_MS = 5_000;

export type LockHandleProbeResult = 'held' | 'none' | 'unavailable';
export type LiveGitProcessProbeResult = 'running' | 'none' | 'unavailable';

export interface WorktreeGitLockDetails {
  /** Repo-relative redacted lock path safe for HTTP responses (e.g. `.git/index.lock`). */
  lockPath: string;
  /** Full filesystem lock path for server-side logs only; must not be sent to clients. */
  absoluteLockPath?: string;
  /** True only when conservative checks confirm an abandoned stale lock. */
  stale: boolean;
  /** Lock age in milliseconds at probe time, when available. */
  ageMs?: number;
}

export interface GitIndexLockProbeDeps {
  now?: () => number;
  platform?: NodeJS.Platform;
  probeOpenHandle?: (lockPath: string) => Promise<LockHandleProbeResult>;
  probeLiveGitProcess?: (
    repoTop: string | null,
  ) => Promise<LiveGitProcessProbeResult>;
  resolveRealPath?: (target: string) => string | null;
}

export type TemporaryIndexCopyResult =
  | { kind: 'ready'; tempDir: string; tempIndexPath: string }
  | { kind: 'locked'; lockPath: string }
  | { kind: 'fallback' };

const INDEX_LOCK_ERROR_PATTERNS = [
  /unable to create '([^'\r\n]+)':\s*file exists/i,
  /unable to create "([^"\r\n]+)":\s*file exists/i,
];

const INDEX_LOCK_SUFFIX_RE = /(?:^|[\\/])index\.lock$/i;

export function parseGitIndexLockErrorPath(
  errorMessage: string,
): string | null {
  for (const pattern of INDEX_LOCK_ERROR_PATTERNS) {
    const match = pattern.exec(errorMessage);
    const candidate = match?.[1]?.trim();
    if (candidate && INDEX_LOCK_SUFFIX_RE.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function formatSafeGitLockPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const gitSegmentIdx = normalized.toLowerCase().lastIndexOf('/.git/');
  let candidate: string | null = null;
  if (gitSegmentIdx >= 0) {
    candidate = normalized.slice(gitSegmentIdx + 1);
  } else if (normalized.toLowerCase().startsWith('.git/')) {
    candidate = normalized;
  }
  if (candidate) {
    const parts = candidate.split('/').filter((segment) => segment.length > 0);
    if (
      parts.length >= 2 &&
      parts[0]!.toLowerCase() === '.git' &&
      parts[parts.length - 1]!.toLowerCase() === 'index.lock' &&
      !parts.some((segment) => segment === '.' || segment === '..')
    ) {
      return parts.join('/');
    }
  }
  return 'index.lock';
}

export function formatGitLockAge(ageMs: number): string {
  const safeMs = Number.isFinite(ageMs) && ageMs >= 0 ? ageMs : 0;
  const minutes = Math.floor(safeMs / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatWorktreeGitLockedMessage(
  details: Pick<WorktreeGitLockDetails, 'lockPath' | 'stale' | 'ageMs'>,
): string {
  if (!details.stale) {
    return (
      `Git index lock (${details.lockPath}) is currently held by another git operation. ` +
      'Wait for it to finish, then try again.'
    );
  }
  const ageSuffix =
    details.ageMs !== undefined
      ? `, ${formatGitLockAge(details.ageMs)} old`
      : '';
  return (
    `Git index lock (${details.lockPath}${ageSuffix}) appears to be stale and is blocking worktree creation. ` +
    'Verify no git process is running, remove the lock file, and try again.'
  );
}

export function buildWorktreeGitLockedRefusal(
  gitLock: WorktreeGitLockDetails,
): {
  success: false;
  code: typeof WORKTREE_GIT_LOCKED_CODE;
  gitLock: WorktreeGitLockDetails;
  error: string;
} {
  return {
    success: false,
    code: WORKTREE_GIT_LOCKED_CODE,
    gitLock,
    error: formatWorktreeGitLockedMessage(gitLock),
  };
}

export async function resolveGitIndexPath(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, 'rev-parse', '--git-path', 'index'],
      {
        cwd,
        env: gitEnv(),
        timeout: GIT_RESOLVE_TIMEOUT_MS,
        encoding: 'utf8',
      },
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? path.resolve(cwd, trimmed) : null;
  } catch {
    return null;
  }
}

export async function resolveGitRepoTopLevel(
  cwd: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, 'rev-parse', '--show-toplevel'],
      {
        cwd,
        env: gitEnv(),
        timeout: GIT_RESOLVE_TIMEOUT_MS,
        encoding: 'utf8',
      },
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? path.resolve(trimmed) : null;
  } catch {
    return null;
  }
}

function defaultResolveRealPath(target: string): string | null {
  try {
    return nodeFs.realpathSync(target);
  } catch {
    return null;
  }
}

function extractCommandExecutableAndRest(
  commandLine: string,
): { executable: string; rest: string } | null {
  const withoutPid = commandLine.trim().replace(/^\d+\s+/, '');
  if (withoutPid.length === 0) return null;

  const firstSpace = withoutPid.search(/\s/);
  const firstToken =
    firstSpace === -1 ? withoutPid : withoutPid.slice(0, firstSpace);
  const firstBase = path.posix
    .basename(firstToken.replace(/\\/g, '/'))
    .replace(/\.exe$/i, '')
    .toLowerCase();
  if (firstBase === 'git' || firstBase.startsWith('git-')) {
    return {
      executable: firstToken,
      rest: firstSpace === -1 ? '' : withoutPid.slice(firstSpace + 1).trim(),
    };
  }

  // Handle macOS developer paths containing spaces (e.g. `/Applications/Xcode 16.app/.../usr/bin/git ...`)
  // without crossing into later absolute-path arguments like `/Users/alice/git`.
  if (
    withoutPid.startsWith('/Applications/') ||
    withoutPid.startsWith('/Library/')
  ) {
    const spacedExe =
      /^(\/(?:Applications|Library)\/(?:(?!\s\/)[^\r\n])+?\/(?:usr\/bin|bin|libexec\/git-core)\/(?:git|git-[^\s/]+))(?:\s+(.*)|$)/i.exec(
        withoutPid,
      );
    if (spacedExe?.[1]) {
      return {
        executable: spacedExe[1],
        rest: (spacedExe[2] ?? '').trim(),
      };
    }
  }

  return null;
}

const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
  '--list-cmds',
]);

function isNonLockingGitDaemon(exeBase: string, subcommand: string): boolean {
  if (
    exeBase === 'git-fsmonitor--daemon' ||
    exeBase.startsWith('git-credential-')
  ) {
    return true;
  }
  if (exeBase === 'git') {
    return (
      subcommand === 'fsmonitor--daemon' ||
      subcommand.startsWith('credential-') ||
      subcommand === 'credential'
    );
  }
  return false;
}

export function isGitProcessLineRelevant(
  commandLine: string,
  repoTop: string | null,
  resolveRealPath: (target: string) => string | null = defaultResolveRealPath,
  processCwd?: string | null,
): boolean {
  const parsed = extractCommandExecutableAndRest(commandLine);
  if (!parsed) return false;

  const exeBase = path.posix
    .basename(parsed.executable.replace(/\\/g, '/'))
    .replace(/\.exe$/i, '')
    .toLowerCase();
  if (exeBase !== 'git' && !exeBase.startsWith('git-')) return false;

  const tokens = parsed.rest.length > 0 ? parsed.rest.split(/\s+/) : [];
  const cDirs: string[] = [];
  let hasExplicitGitDir = false;
  let subcommand = '';

  if (exeBase === 'git') {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token === '--git-dir' || token.startsWith('--git-dir=')) {
        hasExplicitGitDir = true;
        if (token === '--git-dir') i += 1;
        continue;
      }
      if (token === '-C') {
        const next = tokens[i + 1];
        if (next) {
          cDirs.push(next);
          i += 1;
        }
        continue;
      }
      if (token.startsWith('-C') && token.length > 2) {
        cDirs.push(token.slice(2));
        continue;
      }
      if (GIT_GLOBAL_OPTS_WITH_VALUE.has(token)) {
        i += 1;
        continue;
      }
      if (token.startsWith('-')) continue;
      subcommand = token.toLowerCase();
      break;
    }
  }

  if (isNonLockingGitDaemon(exeBase, subcommand)) return false;
  if (hasExplicitGitDir || subcommand === 'worktree') return true;
  if (repoTop === null || exeBase !== 'git') return true;
  // A missing or path-like subcommand means a space-containing -C argument
  // may have been split by whitespace; fail conservative.
  if (cDirs.length > 0 && !/^[a-z][a-z0-9-]*$/.test(subcommand)) return true;

  let effectiveDir: string | null =
    processCwd && path.isAbsolute(processCwd) ? processCwd : null;
  if (cDirs.length === 0 && effectiveDir === null) return true;

  for (const dir of cDirs) {
    if (path.isAbsolute(dir)) {
      effectiveDir = dir;
    } else if (effectiveDir !== null) {
      effectiveDir = path.resolve(effectiveDir, dir);
    } else {
      return true;
    }
  }
  if (effectiveDir === null) return true;

  const realDir = resolveRealPath(effectiveDir);
  const realRepoTop = resolveRealPath(repoTop);
  if (realDir === null || realRepoTop === null) return true;

  return (
    realDir === realRepoTop || realDir.startsWith(`${realRepoTop}${path.sep}`)
  );
}

async function resolvePosixProcessCwds(
  pids: readonly string[],
  platform: NodeJS.Platform,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (pids.length === 0) return result;
  if (platform === 'linux') {
    for (const pid of pids) {
      try {
        result.set(pid, nodeFs.readlinkSync(`/proc/${pid}/cwd`));
      } catch {
        // Unreadable or exited PID; caller treats living unresolved PIDs conservatively.
      }
    }
    return result;
  }
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-a', '-d', 'cwd', '-F', 'pn', '-p', pids.join(',')],
      { timeout: PROBE_TIMEOUT_MS, encoding: 'utf8' },
    );
    let currentPid: string | null = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith('p')) {
        currentPid = line.slice(1).trim();
      } else if (line.startsWith('n') && currentPid) {
        const cwd = line.slice(1).trim();
        if (cwd.length > 0) result.set(currentPid, cwd);
      }
    }
  } catch {
    // lsof unavailable or timed out; caller fails conservative for living PIDs.
  }
  return result;
}

function isPidAlive(pid: string): boolean {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return true;
  try {
    process.kill(num, 0);
    return true;
  } catch (error) {
    return !(isNodeError(error) && error.code === 'ESRCH');
  }
}

async function defaultProbeOpenHandle(
  lockPath: string,
  platform: NodeJS.Platform,
): Promise<LockHandleProbeResult> {
  if (platform === 'win32') return 'unavailable';
  try {
    const { stdout } = await execFileAsync(
      'lsof',
      ['-F', 'p', '--', lockPath],
      {
        timeout: PROBE_TIMEOUT_MS,
        encoding: 'utf8',
      },
    );
    return /^p\d+/m.test(stdout) ? 'held' : 'none';
  } catch (error) {
    const err = error as {
      code?: number | string | null;
      stdout?: string;
      stderr?: string;
    };
    if (
      err.code === 1 &&
      (err.stdout ?? '').trim() === '' &&
      (err.stderr ?? '').trim() === ''
    ) {
      return 'none';
    }
    return 'unavailable';
  }
}

async function defaultProbeLiveGitProcess(
  repoTop: string | null,
  platform: NodeJS.Platform,
  resolveRealPath: (target: string) => string | null,
): Promise<LiveGitProcessProbeResult> {
  if (platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'tasklist',
        ['/FI', 'IMAGENAME eq git.exe', '/FO', 'CSV', '/NH'],
        { timeout: PROBE_TIMEOUT_MS, encoding: 'utf8' },
      );
      return /"git\.exe"/i.test(stdout) ? 'running' : 'none';
    } catch {
      return 'unavailable';
    }
  }

  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    });
    const ownPid = String(process.pid);
    const candidates: Array<{ pid: string; line: string }> = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const pidMatch = /^(\d+)\s+/.exec(line);
      const pid = pidMatch?.[1];
      if (!pid || pid === ownPid) continue;
      if (isGitProcessLineRelevant(line, repoTop, resolveRealPath)) {
        candidates.push({ pid, line });
      }
    }
    if (candidates.length === 0) return 'none';
    if (repoTop === null) return 'running';

    const cwdMap = await resolvePosixProcessCwds(
      candidates.map((c) => c.pid),
      platform,
    );
    for (const { pid, line } of candidates) {
      const pidCwd = cwdMap.get(pid);
      if (pidCwd === undefined) {
        if (isPidAlive(pid)) return 'running';
        continue;
      }
      if (isGitProcessLineRelevant(line, repoTop, resolveRealPath, pidCwd)) {
        return 'running';
      }
    }
    return 'none';
  } catch {
    return 'unavailable';
  }
}

export async function inspectGitIndexLock(
  lockPath: string,
  options?: {
    repoTop?: string | null;
    staleAgeMs?: number;
    treatMissingAsTransientLive?: boolean;
    deps?: GitIndexLockProbeDeps;
  },
): Promise<WorktreeGitLockDetails | null> {
  const displayPath = formatSafeGitLockPath(lockPath);
  const staleAgeMs = options?.staleAgeMs ?? DEFAULT_STALE_LOCK_AGE_MS;
  const now = options?.deps?.now ?? Date.now;
  const platform = options?.deps?.platform ?? process.platform;
  const resolveRealPath =
    options?.deps?.resolveRealPath ?? defaultResolveRealPath;

  let stat: nodeFs.Stats;
  try {
    stat = await fs.lstat(lockPath);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      if (options?.treatMissingAsTransientLive) {
        return {
          lockPath: displayPath,
          absoluteLockPath: lockPath,
          stale: false,
          ageMs: 0,
        };
      }
      return null;
    }
    return {
      lockPath: displayPath,
      absoluteLockPath: lockPath,
      stale: false,
    };
  }

  const rawAgeMs = now() - stat.mtimeMs;
  const ageMs =
    Number.isFinite(rawAgeMs) && rawAgeMs >= 0 ? Math.floor(rawAgeMs) : 0;

  if (
    !stat.isFile() ||
    stat.size !== 0 ||
    !Number.isFinite(rawAgeMs) ||
    rawAgeMs < staleAgeMs
  ) {
    return {
      lockPath: displayPath,
      absoluteLockPath: lockPath,
      stale: false,
      ageMs,
    };
  }

  const probeOpenHandle =
    options?.deps?.probeOpenHandle ??
    ((target: string) => defaultProbeOpenHandle(target, platform));
  const handleState = await probeOpenHandle(lockPath);
  if (handleState === 'held') {
    return {
      lockPath: displayPath,
      absoluteLockPath: lockPath,
      stale: false,
      ageMs,
    };
  }

  const probeLiveGitProcess =
    options?.deps?.probeLiveGitProcess ??
    ((top: string | null) =>
      defaultProbeLiveGitProcess(top, platform, resolveRealPath));
  const gitState = await probeLiveGitProcess(options?.repoTop ?? null);

  return {
    lockPath: displayPath,
    absoluteLockPath: lockPath,
    stale: gitState === 'none',
    ageMs,
  };
}

export async function probeExistingGitIndexLock(
  cwd: string,
  options?: {
    knownGitDir?: string;
    staleAgeMs?: number;
    deps?: GitIndexLockProbeDeps;
  },
): Promise<WorktreeGitLockDetails | null> {
  const lockPath =
    options?.knownGitDir && options.knownGitDir.trim().length > 0
      ? path.join(options.knownGitDir.trim(), 'index.lock')
      : await resolveGitIndexPath(cwd).then((indexPath) =>
          indexPath ? `${indexPath}.lock` : null,
        );
  if (!lockPath) return null;

  // Fast path: 99.9% of requests have no index.lock; avoid resolving repoTop
  // or spawning any probe process when lstat returns ENOENT.
  try {
    await fs.lstat(lockPath);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return null;
    }
  }

  const repoTop = await resolveGitRepoTopLevel(cwd);
  return inspectGitIndexLock(lockPath, {
    repoTop,
    staleAgeMs: options?.staleAgeMs,
    deps: options?.deps,
  });
}

export async function classifyGitIndexLockFailure(
  cwd: string,
  errorMessage: string,
  options?: {
    knownGitDir?: string;
    staleAgeMs?: number;
    deps?: GitIndexLockProbeDeps;
  },
): Promise<WorktreeGitLockDetails | null> {
  const parsedPath = parseGitIndexLockErrorPath(errorMessage);
  if (parsedPath) {
    const resolvedLockPath = path.resolve(cwd, parsedPath);
    const repoTop = await resolveGitRepoTopLevel(cwd);
    return inspectGitIndexLock(resolvedLockPath, {
      repoTop,
      staleAgeMs: options?.staleAgeMs,
      treatMissingAsTransientLive: true,
      deps: options?.deps,
    });
  }
  // Fallback for silent non-zero exits (e.g. git 2.39.5 with a held index.lock)
  // or non-English git diagnostics: only classify as locked if index.lock exists.
  return probeExistingGitIndexLock(cwd, options);
}

export async function prepareTemporaryIndexCopy(
  cwd: string,
): Promise<TemporaryIndexCopyResult> {
  const sourceIndexPath = await resolveGitIndexPath(cwd);
  if (!sourceIndexPath) return { kind: 'fallback' };
  const sourceLockPath = `${sourceIndexPath}.lock`;

  try {
    await fs.lstat(sourceLockPath);
    return { kind: 'locked', lockPath: sourceLockPath };
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      return { kind: 'locked', lockPath: sourceLockPath };
    }
  }

  let indexStat: nodeFs.Stats;
  try {
    indexStat = await fs.lstat(sourceIndexPath);
  } catch {
    return { kind: 'fallback' };
  }
  if (!indexStat.isFile() || indexStat.size > MAX_TEMP_INDEX_COPY_BYTES) {
    return { kind: 'fallback' };
  }

  let tempDir: string | undefined;
  try {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-stash-index-'));
    const tempIndexPath = path.join(tempDir, 'index');
    await fs.copyFile(
      sourceIndexPath,
      tempIndexPath,
      fsConstants.COPYFILE_EXCL,
    );

    // Re-check for a concurrent writer that acquired index.lock during the copy
    // so we never snapshot a racing half-updated index.
    try {
      await fs.lstat(sourceLockPath);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      return { kind: 'locked', lockPath: sourceLockPath };
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        return { kind: 'locked', lockPath: sourceLockPath };
      }
    }

    return { kind: 'ready', tempDir, tempIndexPath };
  } catch {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    return { kind: 'fallback' };
  }
}

export async function captureStashCreateSafe(
  cwd: string,
  errors: SimpleGitOptions['errors'],
): Promise<{
  stashCommit: string;
  captureError: string | null;
  gitLock: WorktreeGitLockDetails | null;
}> {
  const prep = await prepareTemporaryIndexCopy(cwd);
  if (prep.kind === 'locked') {
    const repoTop = await resolveGitRepoTopLevel(cwd);
    const gitLock = (await inspectGitIndexLock(prep.lockPath, {
      repoTop,
      treatMissingAsTransientLive: true,
    })) ?? {
      lockPath: formatSafeGitLockPath(prep.lockPath),
      absoluteLockPath: prep.lockPath,
      stale: false,
      ageMs: 0,
    };
    return {
      stashCommit: '',
      captureError: formatWorktreeGitLockedMessage(gitLock),
      gitLock,
    };
  }

  const { simpleGit } = await loadSimpleGit();
  try {
    if (prep.kind === 'ready') {
      const captureGit = simpleGit(cwd, {
        errors,
        config: ['core.splitIndex=false'],
        allowConfig: ['core.splitIndex'],
        allowEnvironment: ['GIT_INDEX_FILE'],
      }).env({ ...gitEnv(), GIT_INDEX_FILE: prep.tempIndexPath });
      return {
        stashCommit: (await captureGit.stash(['create'])).trim(),
        captureError: null,
        gitLock: null,
      };
    }

    const captureGit = simpleGit(cwd, { errors }).env(gitEnv());
    return {
      stashCommit: (await captureGit.stash(['create'])).trim(),
      captureError: null,
      gitLock: null,
    };
  } catch (error) {
    return {
      stashCommit: '',
      captureError: error instanceof Error ? error.message : String(error),
      gitLock: null,
    };
  } finally {
    if (prep.kind === 'ready') {
      await fs
        .rm(prep.tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}
