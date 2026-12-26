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
import { createDebugLogger } from '../utils/debugLogger.js';
import { isNodeError } from '../utils/errors.js';
import { gitEnv } from '../utils/git-branches.js';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import { loadSimpleGit } from '../utils/load-simple-git.js';
import {
  defaultGitShadowIndexCache,
  readIndexFingerprint,
  type GitShadowIndexCache,
  type SourceIndexFingerprint,
} from './git-shadow-index-cache.js';

const execFileAsync = promisify(execFile);
const debugLogger = createDebugLogger('GIT_INDEX_LOCK');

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
  | {
      kind: 'ready';
      tempDir: string;
      tempIndexPath: string;
      sourceIndexPath?: string;
      sourceLockPath?: string;
      sourceFingerprint?: SourceIndexFingerprint;
      fromShadowCache?: boolean;
    }
  | { kind: 'locked'; lockPath: string }
  | { kind: 'fallback' };

const INDEX_LOCK_ERROR_PATTERNS = [
  /unable to create '([^'\r\n]+)':\s*file exists/i,
  /unable to create "([^"\r\n]+)":\s*file exists/i,
];

const INDEX_LOCK_SUFFIX_RE = /(?:^|[\\/])index\.lock$/i;
const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;
const GIT_ENV_OVERRIDE_RE = /(?:^|\s)(?:GIT_DIR|GIT_INDEX_FILE)=/;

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

// Common lowercase git subcommands safe to recognize when parsing flat `ps`
// output after an unquoted `-C` argument. Anything else fails conservative.
const KNOWN_GIT_SUBCOMMANDS = new Set([
  'add',
  'am',
  'apply',
  'archive',
  'bisect',
  'blame',
  'branch',
  'bundle',
  'cat-file',
  'check-attr',
  'check-ignore',
  'checkout',
  'cherry-pick',
  'clean',
  'clone',
  'commit',
  'config',
  'describe',
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'fetch',
  'for-each-ref',
  'format-patch',
  'fsck',
  'gc',
  'grep',
  'init',
  'log',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'maintenance',
  'merge',
  'merge-base',
  'merge-tree',
  'mv',
  'notes',
  'pack-objects',
  'pull',
  'push',
  'rebase',
  'reflog',
  'remote',
  'repack',
  'reset',
  'restore',
  'rev-list',
  'rev-parse',
  'revert',
  'rm',
  'shortlog',
  'show',
  'show-ref',
  'sparse-checkout',
  'stash',
  'status',
  'submodule',
  'switch',
  'symbolic-ref',
  'tag',
  'update-index',
  'update-ref',
  'verify-commit',
  'verify-pack',
  'worktree',
  'write-tree',
]);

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

export function formatGitLockLocatorForDisplay(lockPath: string): string {
  return lockPath.includes('/')
    ? lockPath
    : `${lockPath} (see daemon log for full path)`;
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
  const locator = formatGitLockLocatorForDisplay(details.lockPath);
  if (!details.stale) {
    return (
      `Git index lock (${locator}) is currently held by another git operation. ` +
      'Wait for it to finish, then try again.'
    );
  }
  const ageSuffix =
    details.ageMs !== undefined
      ? `, ${formatGitLockAge(details.ageMs)} old`
      : '';
  return (
    `Git index lock (${locator}${ageSuffix}) appears to be stale and is blocking worktree creation. ` +
    'Verify no git process or other tool is using it, remove the lock file, and try again.'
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

export interface ShadowCachePolicy {
  trustCtime: boolean;
  oidBytes: 20 | 32;
}

const DEFAULT_SHADOW_CACHE_POLICY: ShadowCachePolicy = {
  trustCtime: true,
  oidBytes: 20,
};

// Git also parses integer booleans (for example `00` and `0x0`) as false.
// Enable caching only for explicit canonical true spellings; every other
// present spelling bypasses the cache conservatively.
const SHADOW_CACHE_TRUSTCTIME_TRUE_VALUES = new Set(['true', 'yes', 'on', '1']);

async function resolveShadowCachePolicy(
  cwd: string,
): Promise<ShadowCachePolicy> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        ...NO_EXEC_CONFIG,
        'config',
        '-z',
        '--includes',
        '--get-regexp',
        '^(core\\.trustctime|core\\.checkstat|extensions\\.objectformat)$',
      ],
      {
        cwd,
        env: gitEnv(),
        timeout: GIT_RESOLVE_TIMEOUT_MS,
        encoding: 'utf8',
      },
    );
    let trustCtime = true;
    let checkStatMinimal = false;
    let oidBytes: 20 | 32 = 20;
    for (const record of stdout.split('\0')) {
      if (record.length === 0) continue;
      const separator = record.indexOf('\n');
      const key = (
        separator === -1 ? record : record.slice(0, separator)
      ).toLowerCase();
      const raw = (separator === -1 ? '' : record.slice(separator + 1))
        .trim()
        .toLowerCase();
      if (key === 'core.trustctime') {
        trustCtime = SHADOW_CACHE_TRUSTCTIME_TRUE_VALUES.has(raw);
      } else if (key === 'core.checkstat') {
        checkStatMinimal = raw !== '' && raw !== 'default';
      } else if (key === 'extensions.objectformat') {
        oidBytes = raw === 'sha256' ? 32 : 20;
      }
    }
    return { trustCtime: trustCtime && !checkStatMinimal, oidBytes };
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) {
      // `git config --get-regexp` exits 1 when neither key is configured.
      return { ...DEFAULT_SHADOW_CACHE_POLICY };
    }
    return { trustCtime: false, oidBytes: 20 };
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

export async function hasUnmergedGitIndex(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, 'ls-files', '-u'],
      {
        cwd,
        env: gitEnv(),
        timeout: GIT_RESOLVE_TIMEOUT_MS,
        encoding: 'utf8',
      },
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

function defaultResolveRealPath(target: string): string | null {
  try {
    return nodeFs.realpathSync(target);
  } catch {
    return null;
  }
}

function getExecutableBase(executable: string): string {
  return path.posix
    .basename(executable.replace(/\\/g, '/'))
    .replace(/\.exe$/i, '')
    .toLowerCase();
}

function isGitExecutableBase(exeBase: string): boolean {
  return exeBase === 'git' || exeBase.startsWith('git-');
}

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

function isAbsoluteCrossPlatformPath(p: string): boolean {
  return p.startsWith('/') || WINDOWS_ABS_RE.test(p) || p.startsWith('\\\\');
}

function normalizeComparablePath(p: string): string {
  let normalized = p.replace(/\\/g, '/');
  if (WINDOWS_ABS_RE.test(p)) {
    normalized = `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`;
  }
  while (
    normalized.length > 1 &&
    normalized.endsWith('/') &&
    !(normalized.length === 3 && normalized[1] === ':')
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function joinCrossPlatformPath(base: string, rel: string): string {
  if (WINDOWS_ABS_RE.test(base) || base.includes('\\')) {
    return path.win32.resolve(base, rel);
  }
  return path.posix.resolve(base, rel);
}

function isPathWithinOrEqual(candidate: string, repoTop: string): boolean {
  const normCand = normalizeComparablePath(candidate);
  const normTop = normalizeComparablePath(repoTop);
  if (normCand === normTop) return true;
  const prefix = normTop.endsWith('/') ? normTop : `${normTop}/`;
  return normCand.startsWith(prefix);
}

function isWhitespacePrefixOfPath(candidate: string, target: string): boolean {
  const normCand = normalizeComparablePath(candidate);
  const normTarget = normalizeComparablePath(target);
  return normTarget.startsWith(`${normCand} `);
}

function extractCommandExecutableAndRest(
  commandLine: string,
  exactExecutable?: string,
): { executable: string; rest: string; unparsedPrefix?: boolean } | null {
  const withoutPid = commandLine.trim().replace(/^\d+\s+/, '');
  if (withoutPid.length === 0) return null;

  if (exactExecutable !== undefined) {
    const exeBase = getExecutableBase(exactExecutable);
    if (!isGitExecutableBase(exeBase)) return null;
    if (withoutPid === exactExecutable) {
      return { executable: exactExecutable, rest: '' };
    }
    if (
      withoutPid.startsWith(exactExecutable) &&
      /\s/.test(withoutPid[exactExecutable.length] ?? '')
    ) {
      return {
        executable: exactExecutable,
        rest: withoutPid.slice(exactExecutable.length).trim(),
      };
    }
    return {
      executable: exactExecutable,
      rest: '',
      unparsedPrefix: true,
    };
  }

  // Quoted executable (Windows CommandLine or shell-quoted paths with spaces).
  const quoted = /^"([^"\r\n]+)"(?:\s+(.*)|$)|^'([^'\r\n]+)'(?:\s+(.*)|$)/.exec(
    withoutPid,
  );
  const quotedExe = quoted?.[1] ?? quoted?.[3];
  if (quotedExe) {
    const base = getExecutableBase(quotedExe);
    if (isGitExecutableBase(base)) {
      return {
        executable: quotedExe,
        rest: (quoted?.[2] ?? quoted?.[4] ?? '').trim(),
      };
    }
    return null;
  }

  const firstSpace = withoutPid.search(/\s/);
  const firstToken =
    firstSpace === -1 ? withoutPid : withoutPid.slice(0, firstSpace);
  if (isGitExecutableBase(getExecutableBase(firstToken))) {
    return {
      executable: firstToken,
      rest: firstSpace === -1 ? '' : withoutPid.slice(firstSpace + 1).trim(),
    };
  }

  // Unquoted POSIX executable path containing spaces (e.g. `/Users/alice/My Tools/bin/git ...`
  // or `/Applications/Xcode 16.app/.../git ...`), without crossing into a later
  // flag or absolute-path argument (e.g. `--bin=/opt/bin/git` or `/Users/alice/git`).
  if (withoutPid.startsWith('/')) {
    const spacedPosix =
      /^(\/(?:(?!\s(?:-|\/))[^\r\n])+?\/(?:git|git-[^\s/]+))(?:\s+(.*)|$)/i.exec(
        withoutPid,
      );
    if (spacedPosix?.[1]) {
      return {
        executable: spacedPosix[1],
        rest: (spacedPosix[2] ?? '').trim(),
      };
    }
  }

  // Unquoted Windows executable path containing spaces (e.g. `C:\Program Files\Git\cmd\git.exe ...`).
  if (WINDOWS_ABS_RE.test(withoutPid)) {
    const spacedWin =
      /^([a-zA-Z]:\\(?:(?!\s(?:-|[a-zA-Z]:\\))[^\r\n])+?\\(?:git|git-[^\s\\]+)(?:\.exe)?)(?:\s+(.*)|$)/i.exec(
        withoutPid,
      );
    if (spacedWin?.[1]) {
      return {
        executable: spacedWin[1],
        rest: (spacedWin[2] ?? '').trim(),
      };
    }
  }

  return null;
}

function tokenizeFlatArgs(rest: string): {
  tokens: string[];
  hadQuotes: boolean;
} {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hadQuotes = false;

  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hadQuotes = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return { tokens, hadQuotes };
}

function scanGitGlobalArgs(args: readonly string[]): {
  cDirs: string[];
  hasExplicitGitDir: boolean;
  rawSubcommand: string;
  subcommandIndex: number;
} {
  const cDirs: string[] = [];
  let hasExplicitGitDir = false;
  let rawSubcommand = '';
  let subcommandIndex = -1;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--git-dir' || token.startsWith('--git-dir=')) {
      hasExplicitGitDir = true;
      if (token === '--git-dir') i += 1;
      continue;
    }
    if (token === '-C') {
      const next = args[i + 1];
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
    rawSubcommand = token;
    subcommandIndex = i;
    break;
  }

  return { cDirs, hasExplicitGitDir, rawSubcommand, subcommandIndex };
}

function evaluateParsedGitArgs(params: {
  exeBase: string;
  args: readonly string[];
  repoTop: string | null;
  resolveRealPath: (target: string) => string | null;
  processCwd?: string | null;
  strictFlatSplitGuard: boolean;
}): boolean {
  const {
    exeBase,
    args,
    repoTop,
    resolveRealPath,
    processCwd,
    strictFlatSplitGuard,
  } = params;
  const { cDirs, hasExplicitGitDir, rawSubcommand, subcommandIndex } =
    exeBase === 'git'
      ? scanGitGlobalArgs(args)
      : {
          cDirs: [],
          hasExplicitGitDir: false,
          rawSubcommand: '',
          subcommandIndex: -1,
        };

  const subcommand = rawSubcommand.toLowerCase();
  if (isNonLockingGitDaemon(exeBase, subcommand)) return false;
  if (hasExplicitGitDir || subcommand === 'worktree') return true;
  if (repoTop === null || exeBase !== 'git') return true;

  if (strictFlatSplitGuard && cDirs.length > 0) {
    // Reject uppercase/non-subcommand tokens left behind by a space-split `-C`
    // path (e.g. `-C /work/My Repo status` -> `rawSubcommand === 'Repo'`).
    if (
      rawSubcommand.length === 0 ||
      rawSubcommand !== subcommand ||
      !KNOWN_GIT_SUBCOMMANDS.has(subcommand)
    ) {
      return true;
    }
    // Also reject when a space-split lowercase word happens to collide with a
    // known subcommand while the next token is also a git subcommand.
    const nextToken = args[subcommandIndex + 1];
    if (
      nextToken &&
      nextToken === nextToken.toLowerCase() &&
      KNOWN_GIT_SUBCOMMANDS.has(nextToken) &&
      subcommand !== 'help'
    ) {
      return true;
    }
  }

  let effectiveDir: string | null =
    processCwd && isAbsoluteCrossPlatformPath(processCwd) ? processCwd : null;
  if (cDirs.length === 0 && effectiveDir === null) return true;

  for (const dir of cDirs) {
    if (isAbsoluteCrossPlatformPath(dir)) {
      effectiveDir = dir;
    } else if (effectiveDir !== null) {
      effectiveDir = joinCrossPlatformPath(effectiveDir, dir);
    } else {
      return true;
    }
  }
  if (effectiveDir === null) return true;

  if (strictFlatSplitGuard && isWhitespacePrefixOfPath(effectiveDir, repoTop)) {
    return true;
  }

  const realDir = resolveRealPath(effectiveDir);
  const realRepoTop = resolveRealPath(repoTop);
  if (realDir === null || realRepoTop === null) return true;

  if (strictFlatSplitGuard && isWhitespacePrefixOfPath(realDir, realRepoTop)) {
    return true;
  }

  return isPathWithinOrEqual(realDir, realRepoTop);
}

export function isGitArgvRelevant(
  argv: readonly string[],
  repoTop: string | null,
  resolveRealPath: (target: string) => string | null = defaultResolveRealPath,
  processCwd?: string | null,
): boolean {
  const exe = argv[0];
  if (!exe) return false;
  const exeBase = getExecutableBase(exe);
  if (!isGitExecutableBase(exeBase)) return false;

  return evaluateParsedGitArgs({
    exeBase,
    args: argv.slice(1),
    repoTop,
    resolveRealPath,
    processCwd,
    strictFlatSplitGuard: false,
  });
}

export function isGitProcessLineRelevant(
  commandLine: string,
  repoTop: string | null,
  resolveRealPath: (target: string) => string | null = defaultResolveRealPath,
  processCwd?: string | null,
  exactExecutable?: string,
): boolean {
  const parsed = extractCommandExecutableAndRest(commandLine, exactExecutable);
  if (!parsed) return false;
  if (parsed.unparsedPrefix) return true;

  const exeBase = getExecutableBase(parsed.executable);
  if (!isGitExecutableBase(exeBase)) return false;

  const { tokens, hadQuotes } = tokenizeFlatArgs(parsed.rest);
  return evaluateParsedGitArgs({
    exeBase,
    args: tokens,
    repoTop,
    resolveRealPath,
    processCwd,
    strictFlatSplitGuard: !hadQuotes,
  });
}

export function parseLsofCwdOutput(stdout: string): Map<string, string> {
  const result = new Map<string, string>();
  let currentPid: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      currentPid = line.slice(1).trim();
    } else if (line.startsWith('n') && currentPid) {
      const cwd = line.slice(1).trim();
      if (cwd.length > 0) result.set(currentPid, cwd);
    }
  }
  return result;
}

export async function resolvePosixProcessCwds(
  pids: readonly string[],
  platform: NodeJS.Platform,
  runLsof?: (args: readonly string[]) => Promise<{ stdout: string }>,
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
  const lsofArgs = ['-a', '-d', 'cwd', '-F', 'pn', '-p', pids.join(',')];
  try {
    const { stdout } = runLsof
      ? await runLsof(lsofArgs)
      : await execFileAsync('lsof', lsofArgs, {
          timeout: PROBE_TIMEOUT_MS,
          encoding: 'utf8',
        });
    return parseLsofCwdOutput(stdout);
  } catch (error) {
    // lsof exits 1 when any single requested PID exited while still writing
    // valid p/n records for every surviving PID to stdout.
    const err = error as { stdout?: unknown };
    if (typeof err.stdout === 'string' && err.stdout.length > 0) {
      return parseLsofCwdOutput(err.stdout);
    }
    return result;
  }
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

function parseProcEnvironHasGitOverride(buf: Buffer): boolean {
  for (const entry of buf.toString('utf8').split('\0')) {
    if (entry.startsWith('GIT_DIR=') || entry.startsWith('GIT_INDEX_FILE=')) {
      return true;
    }
  }
  return false;
}

async function probeLinuxLiveGitProcess(
  repoTop: string | null,
  resolveRealPath: (target: string) => string | null,
): Promise<LiveGitProcessProbeResult> {
  let entries: string[];
  try {
    entries = await fs.readdir('/proc');
  } catch {
    return 'unavailable';
  }

  const ownPid = String(process.pid);
  for (const entry of entries) {
    if (!/^\d+$/.test(entry) || entry === ownPid) continue;

    let cmdlineBuf: Buffer;
    try {
      cmdlineBuf = await fs.readFile(`/proc/${entry}/cmdline`);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') continue;
      try {
        const comm = (await fs.readFile(`/proc/${entry}/comm`, 'utf8')).trim();
        if (isGitExecutableBase(getExecutableBase(comm))) return 'running';
      } catch (commErr) {
        if (!(isNodeError(commErr) && commErr.code === 'ENOENT')) {
          return 'running';
        }
      }
      continue;
    }

    const argv = cmdlineBuf
      .toString('utf8')
      .split('\0')
      .filter((part) => part.length > 0);
    if (argv.length === 0) continue;
    if (!isGitExecutableBase(getExecutableBase(argv[0]!))) continue;
    if (repoTop === null) return 'running';

    try {
      const envBuf = await fs.readFile(`/proc/${entry}/environ`);
      if (parseProcEnvironHasGitOverride(envBuf)) return 'running';
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') continue;
      return 'running';
    }

    let pidCwd: string;
    try {
      pidCwd = await fs.readlink(`/proc/${entry}/cwd`);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') continue;
      return 'running';
    }

    if (isGitArgvRelevant(argv, repoTop, resolveRealPath, pidCwd)) {
      return 'running';
    }
  }

  return 'none';
}

function parsePidValueTable(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(rawLine);
    if (match?.[1] && match[2] !== undefined) {
      map.set(match[1], match[2].trim());
    }
  }
  return map;
}

async function probeBsdCandidateEnvOverrides(
  pids: readonly string[],
): Promise<Set<string> | null> {
  const overridden = new Set<string>();
  if (pids.length === 0) return overridden;
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-E', '-ww', '-p', pids.join(','), '-o', 'pid=,command='],
      {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
    );
    for (const [pid, cmdAndEnv] of parsePidValueTable(stdout)) {
      if (GIT_ENV_OVERRIDE_RE.test(cmdAndEnv)) {
        overridden.add(pid);
      }
    }
    return overridden;
  } catch (error) {
    const err = error as { stdout?: unknown };
    if (typeof err.stdout === 'string' && err.stdout.length > 0) {
      for (const [pid, cmdAndEnv] of parsePidValueTable(err.stdout)) {
        if (GIT_ENV_OVERRIDE_RE.test(cmdAndEnv)) {
          overridden.add(pid);
        }
      }
      return overridden;
    }
    return pids.some((pid) => isPidAlive(pid)) ? null : overridden;
  }
}

async function probeBsdLiveGitProcess(
  repoTop: string | null,
  platform: NodeJS.Platform,
  resolveRealPath: (target: string) => string | null,
): Promise<LiveGitProcessProbeResult> {
  try {
    const [{ stdout: commStdout }, { stdout: argsStdout }] = await Promise.all([
      execFileAsync('ps', ['-eo', 'pid=,comm='], {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      }),
      execFileAsync('ps', ['-eo', 'pid=,args='], {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      }),
    ]);

    const ownPid = String(process.pid);
    const commMap = parsePidValueTable(commStdout);
    const argsMap = parsePidValueTable(argsStdout);
    const allGitProcs: Array<{
      pid: string;
      comm: string;
      line: string;
      forceRunning: boolean;
    }> = [];

    for (const [pid, comm] of commMap) {
      if (pid === ownPid) continue;
      const exeBase = getExecutableBase(comm);
      if (!isGitExecutableBase(exeBase)) continue;
      if (isNonLockingGitDaemon(exeBase, '')) continue;

      const argsLine = argsMap.get(pid);
      if (argsLine === undefined) {
        if (isPidAlive(pid)) {
          allGitProcs.push({ pid, comm, line: comm, forceRunning: true });
        }
        continue;
      }
      const line = `${pid} ${argsLine}`;
      const parsed = extractCommandExecutableAndRest(line, comm);
      if (parsed && !parsed.unparsedPrefix && exeBase === 'git') {
        const { tokens } = tokenizeFlatArgs(parsed.rest);
        const { rawSubcommand } = scanGitGlobalArgs(tokens);
        if (isNonLockingGitDaemon(exeBase, rawSubcommand.toLowerCase())) {
          continue;
        }
      }
      allGitProcs.push({ pid, comm, line, forceRunning: false });
    }

    if (allGitProcs.length === 0) return 'none';
    if (repoTop === null) return 'running';
    if (allGitProcs.some((c) => c.forceRunning)) return 'running';

    // Check GIT_DIR / GIT_INDEX_FILE across all live git processes BEFORE -C
    // filtering so `GIT_DIR=/this/.git git -C /other status` cannot slip past.
    const envOverridden = await probeBsdCandidateEnvOverrides(
      allGitProcs.map((p) => p.pid),
    );
    if (envOverridden === null || envOverridden.size > 0) return 'running';

    const candidates = allGitProcs.filter(({ comm, line }) =>
      isGitProcessLineRelevant(line, repoTop, resolveRealPath, undefined, comm),
    );
    if (candidates.length === 0) return 'none';

    const cwdMap = await resolvePosixProcessCwds(
      candidates.map((c) => c.pid),
      platform,
    );

    for (const { pid, comm, line } of candidates) {
      const pidCwd = cwdMap.get(pid);
      if (pidCwd === undefined) {
        if (isPidAlive(pid)) return 'running';
        continue;
      }
      if (
        isGitProcessLineRelevant(line, repoTop, resolveRealPath, pidCwd, comm)
      ) {
        return 'running';
      }
    }
    return 'none';
  } catch {
    return 'unavailable';
  }
}

async function probeWindowsLiveGitProcess(
  repoTop: string | null,
  resolveRealPath: (target: string) => string | null,
): Promise<LiveGitProcessProbeResult> {
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process -Filter "Name=\'git.exe\'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }',
      ],
      { timeout: PROBE_TIMEOUT_MS, encoding: 'utf8' },
    );
    const ownPid = String(process.pid);
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(\d+)(?:\s+(.*))?$/.exec(line);
      const pid = match?.[1];
      if (!pid || pid === ownPid) continue;
      const cmdLine = (match?.[2] ?? '').trim();
      if (cmdLine.length === 0) return 'running';
      if (isGitProcessLineRelevant(line, repoTop, resolveRealPath)) {
        return 'running';
      }
    }
    return 'none';
  } catch {
    // Fall back to tasklist if PowerShell CIM query is unavailable.
  }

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

async function defaultProbeLiveGitProcess(
  repoTop: string | null,
  platform: NodeJS.Platform,
  resolveRealPath: (target: string) => string | null,
): Promise<LiveGitProcessProbeResult> {
  if (platform === 'win32') {
    return probeWindowsLiveGitProcess(repoTop, resolveRealPath);
  }
  if (platform === 'linux') {
    return probeLinuxLiveGitProcess(repoTop, resolveRealPath);
  }
  return probeBsdLiveGitProcess(repoTop, platform, resolveRealPath);
}

export async function inspectGitIndexLock(
  lockPath: string,
  options?: {
    repoTop?: string | null;
    treatMissingAsTransientLive?: boolean;
    deps?: GitIndexLockProbeDeps;
  },
): Promise<WorktreeGitLockDetails | null> {
  const displayPath = formatSafeGitLockPath(lockPath);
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
    rawAgeMs < DEFAULT_STALE_LOCK_AGE_MS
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
    deps: options?.deps,
  });
}

export async function probeWorktreeCarryPreflightRefusal(
  cwd: string,
  options?: { knownGitDir?: string; deps?: GitIndexLockProbeDeps },
): Promise<{
  success: false;
  code: string;
  error: string;
  gitLock?: WorktreeGitLockDetails;
} | null> {
  const preLock = await probeExistingGitIndexLock(cwd, options);
  if (preLock === null) return null;
  if (await hasUnmergedGitIndex(cwd)) {
    return {
      success: false,
      code: 'worktree_merge_in_progress',
      error:
        'The workspace has an in-progress merge or rebase (unmerged files). ' +
        'Resolve or abort it before starting a worktree session.',
    };
  }
  return buildWorktreeGitLockedRefusal(preLock);
}

export async function classifyGitIndexLockFailure(
  cwd: string,
  errorMessage: string,
  options?: {
    knownGitDir?: string;
    deps?: GitIndexLockProbeDeps;
  },
): Promise<WorktreeGitLockDetails | null> {
  const parsedPath = parseGitIndexLockErrorPath(errorMessage);
  if (parsedPath) {
    const resolvedLockPath = path.resolve(cwd, parsedPath);
    const repoTop = await resolveGitRepoTopLevel(cwd);
    return inspectGitIndexLock(resolvedLockPath, {
      repoTop,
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
  options?: {
    knownIndexPath?: string;
    shadowCache?: GitShadowIndexCache | null;
  },
): Promise<TemporaryIndexCopyResult> {
  const sourceIndexPath =
    options?.knownIndexPath || (await resolveGitIndexPath(cwd));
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

  let sourceFingerprint = await readIndexFingerprint(
    sourceIndexPath,
    MAX_TEMP_INDEX_COPY_BYTES,
  );
  if (!sourceFingerprint) {
    return { kind: 'fallback' };
  }

  const shadowCache =
    options?.shadowCache === undefined
      ? defaultGitShadowIndexCache
      : options.shadowCache;

  if (shadowCache !== null && shadowCache.hasCachedEntry(sourceIndexPath)) {
    const policy = await resolveShadowCachePolicy(cwd);
    if (!policy.trustCtime) {
      await shadowCache.invalidate(sourceIndexPath);
    } else {
      const leased = await shadowCache.lease(
        sourceIndexPath,
        sourceLockPath,
        sourceFingerprint,
      );
      if (leased.kind === 'locked') {
        return { kind: 'locked', lockPath: leased.lockPath };
      }
      if (leased.kind === 'hit') {
        return {
          kind: 'ready',
          tempDir: leased.tempDir,
          tempIndexPath: leased.tempIndexPath,
          sourceIndexPath,
          sourceLockPath,
          sourceFingerprint,
          fromShadowCache: true,
        };
      }
      // Re-read fingerprint after a miss in case the source index changed
      // during a stale-entry invalidation before we copy the source index below.
      sourceFingerprint = await readIndexFingerprint(
        sourceIndexPath,
        MAX_TEMP_INDEX_COPY_BYTES,
      );
      if (!sourceFingerprint) {
        return { kind: 'fallback' };
      }
    }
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
    // Git uses the index file's mtime as the racily-clean baseline; a copy
    // with a fresh mtime hides same-second equal-size edits behind stale stat
    // entries. Restore the source second (whole-second is conservative).
    const baselineSeconds = Number(sourceFingerprint.mtimeNs / 1_000_000_000n);
    await fs.utimes(tempIndexPath, baselineSeconds, baselineSeconds);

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

    return {
      kind: 'ready',
      tempDir,
      tempIndexPath,
      sourceIndexPath,
      sourceLockPath,
      sourceFingerprint,
      fromShadowCache: false,
    };
  } catch {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    return { kind: 'fallback' };
  }
}

async function leaseRefreshedShadowIndex(
  cwd: string,
  options?: {
    knownIndexPath?: string;
    shadowCache?: GitShadowIndexCache | null;
  },
): Promise<{ tempDir: string; tempIndexPath: string } | null> {
  const shadowCache =
    options?.shadowCache === undefined
      ? defaultGitShadowIndexCache
      : options.shadowCache;
  if (shadowCache === null) return null;
  const sourceIndexPath =
    options?.knownIndexPath || (await resolveGitIndexPath(cwd));
  if (!sourceIndexPath) return null;
  if (!shadowCache.hasCachedEntry(sourceIndexPath)) return null;
  const policy = await resolveShadowCachePolicy(cwd);
  if (!policy.trustCtime) {
    await shadowCache.invalidate(sourceIndexPath);
    return null;
  }
  const fingerprint = await readIndexFingerprint(
    sourceIndexPath,
    MAX_TEMP_INDEX_COPY_BYTES,
  );
  if (!fingerprint) return null;
  const leased = await shadowCache.lease(
    sourceIndexPath,
    `${sourceIndexPath}.lock`,
    fingerprint,
  );
  return leased.kind === 'hit'
    ? { tempDir: leased.tempDir, tempIndexPath: leased.tempIndexPath }
    : null;
}

/**
 * Lease a refreshed shadow-index copy for follow-up read-only git commands
 * (e.g. `status --porcelain`) so they do not re-read stale-stat files against
 * the source index. Falls back to `undefined` when no valid cached shadow
 * exists, and deletes the leased temp dir after `fn` settles.
 */
export async function withRefreshedShadowIndex<T>(
  cwd: string,
  options:
    | {
        knownIndexPath?: string;
        shadowCache?: GitShadowIndexCache | null;
      }
    | undefined,
  fn: (indexFilePath: string | undefined) => Promise<T>,
): Promise<T> {
  const lease = await leaseRefreshedShadowIndex(cwd, options);
  try {
    return await fn(lease?.tempIndexPath);
  } finally {
    if (lease) {
      await fs
        .rm(lease.tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}

export interface CaptureStashCreateOptions {
  knownIndexPath?: string;
  knownRepoTop?: string | null;
  shadowCache?: GitShadowIndexCache | null;
}

export interface CaptureStashCreateResult {
  stashCommit: string;
  captureError: string | null;
  gitLock: WorktreeGitLockDetails | null;
  statRefreshRecovered: boolean;
  fromShadowCache: boolean;
}

export async function captureStashCreateSafe(
  cwd: string,
  errors: SimpleGitOptions['errors'],
  options?: CaptureStashCreateOptions,
): Promise<CaptureStashCreateResult> {
  const shadowCache =
    options?.shadowCache === undefined
      ? defaultGitShadowIndexCache
      : options.shadowCache;
  const prep = await prepareTemporaryIndexCopy(cwd, {
    knownIndexPath: options?.knownIndexPath,
    shadowCache,
  });
  if (prep.kind === 'locked') {
    const repoTop =
      options?.knownRepoTop !== undefined
        ? options.knownRepoTop
        : await resolveGitRepoTopLevel(cwd);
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
      statRefreshRecovered: false,
      fromShadowCache: false,
    };
  }

  let lastResult: {
    exitCode: number;
    hasOutput: boolean;
    hadPriorError: boolean;
  } | null = null;
  const getLastResult = () => lastResult;
  const observedErrors: NonNullable<SimpleGitOptions['errors']> = (
    error,
    result,
  ) => {
    const hasOutput =
      Buffer.concat([...result.stdOut, ...result.stdErr])
        .toString('utf8')
        .trim().length > 0;
    lastResult = {
      exitCode: result.exitCode,
      hasOutput,
      hadPriorError: error !== undefined,
    };
    const detected = errors ? errors(error, result) : error;
    // simple-git wraps non-GitError instances via `new GitError(task, String(e))`,
    // which prepends a duplicate "Error: " prefix. Returning a Buffer lets
    // errorDetectionPlugin build a native GitError with the exact message.
    if (
      detected !== error &&
      detected instanceof Error &&
      detected.constructor === Error &&
      detected.message.length > 0
    ) {
      return Buffer.from(detected.message, 'utf8');
    }
    return detected;
  };

  const { simpleGit } = await loadSimpleGit();
  const usedTempIndex = prep.kind === 'ready';
  const fromShadowCache =
    prep.kind === 'ready' && prep.fromShadowCache === true;
  const startedAt = Date.now();
  const scanStartedAtSeconds = Math.floor(startedAt / 1000);
  let outcome: CaptureStashCreateResult | undefined;

  try {
    const captureGit =
      prep.kind === 'ready'
        ? simpleGit(cwd, {
            errors: observedErrors,
            config: ['core.splitIndex=false'],
            allowConfig: ['core.splitIndex'],
            allowEnvironment: ['GIT_INDEX_FILE'],
          }).env({ ...gitEnv(), GIT_INDEX_FILE: prep.tempIndexPath })
        : simpleGit(cwd, { errors: observedErrors }).env(gitEnv());

    try {
      const stashCommit = (await captureGit.stash(['create'])).trim();
      if (fromShadowCache) {
        debugLogger.debug(
          `captureStashCreateSafe shadow cache hit: usedTempIndex=true fromShadowCache=true retried=false exitCode=0 durationMs=${Date.now() - startedAt} statRefreshRecovered=false`,
        );
      }
      outcome = {
        stashCommit,
        captureError: null,
        gitLock: null,
        statRefreshRecovered: false,
        fromShadowCache,
      };
    } catch (firstError) {
      const firstResult = getLastResult();
      if (
        !firstResult ||
        firstResult.exitCode !== 1 ||
        firstResult.hasOutput ||
        firstResult.hadPriorError
      ) {
        throw firstError;
      }
      // `git stash create` exits 1 with empty output when the index carries
      // stale stat metadata on an otherwise clean tree, after refreshing
      // $GIT_INDEX_FILE in place. Re-run once against that refreshed index;
      // persistent failures stay fail-closed.
      lastResult = null;
      try {
        const stashCommit = (await captureGit.stash(['create'])).trim();
        if (
          prep.kind === 'ready' &&
          shadowCache !== null &&
          prep.sourceIndexPath &&
          prep.sourceFingerprint
        ) {
          const policy = await resolveShadowCachePolicy(cwd);
          if (policy.trustCtime) {
            await shadowCache.store(
              prep.sourceIndexPath,
              prep.sourceFingerprint,
              prep.tempIndexPath,
              prep.sourceLockPath,
              {
                requireStableStatBaseline: {
                  oidBytes: policy.oidBytes,
                  scanStartedAtSeconds,
                },
              },
            );
          }
        }
        debugLogger.info(
          `captureStashCreateSafe recovered after silent exit 1: usedTempIndex=${usedTempIndex} fromShadowCache=${fromShadowCache} retried=true exitCode=0 durationMs=${Date.now() - startedAt} statRefreshRecovered=true`,
        );
        outcome = {
          stashCommit,
          captureError: null,
          gitLock: null,
          statRefreshRecovered: true,
          fromShadowCache,
        };
      } catch (retryError) {
        debugLogger.warn(
          `captureStashCreateSafe retry failed: stage=stash_create usedTempIndex=${usedTempIndex} fromShadowCache=${fromShadowCache} retried=true exitCode=${getLastResult()?.exitCode ?? 'unknown'} durationMs=${Date.now() - startedAt} statRefreshRecovered=false`,
        );
        throw retryError;
      }
    }
  } catch (error) {
    outcome = {
      stashCommit: '',
      captureError: error instanceof Error ? error.message : String(error),
      gitLock: null,
      statRefreshRecovered: false,
      fromShadowCache,
    };
  } finally {
    if (prep.kind === 'ready') {
      await fs
        .rm(prep.tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }

  return outcome!;
}
