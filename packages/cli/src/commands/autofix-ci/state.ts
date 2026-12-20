/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import {
  HOSTNAME_RE,
  isOwnerRepo,
  normalizeGhHostForUrl,
} from '../review/lib/gh.js';
import { gitOpt } from '../review/lib/git.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '../../config/settings.js';
import {
  getTrustedFoldersPath,
  loadTrustedFoldersFresh,
  LoadedTrustedFolders,
} from '@qwen-code/settings/config/trustedFolders.js';
import { v1ToV2Migration } from '@qwen-code/settings/config/migration/versions/v1-to-v2.js';
import { parseJsoncObject } from '@qwen-code/settings/utils/jsonc-editor.js';
import { AutofixCiRefusal } from './refusal.js';
import {
  CI_GUARD_LIMITS,
  DEFAULT_CI_GUARD_CONFIG,
  DEFAULT_PROTECTED_PATHS,
  type AutofixCiState,
  type CiGuardConfig,
  type CiGuardFixStrategy,
  type CiGuardMode,
} from './types.js';

const NO_FOLLOW =
  typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
const MAX_STATE_BYTES = 1024 * 1024;
const STALE_LOCK_MS = 30 * 60 * 1000;

export interface AutofixCiPaths {
  root: string;
  tmpDir: string;
  slug: string;
  statePath: string;
  lockPath: string;
  briefPath: string;
  logPath: string;
}

const INVALID_GIT_REF_CHARS_RE = /[\s~^:?*[\]\\]/;
const VALID_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a git branch name against git check-ref-format rules and rejects
 * leading dashes so the value can never be parsed as a CLI flag by `git`/`gh`.
 */
export function isValidGitRefName(branch: string): boolean {
  const trimmed = branch.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/')
  ) {
    return false;
  }
  if (trimmed.endsWith('.') || trimmed.endsWith('.lock')) return false;
  if (
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.includes('//') ||
    trimmed === '@'
  ) {
    return false;
  }
  if (hasControlChar(trimmed) || INVALID_GIT_REF_CHARS_RE.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split('/');
  if (segments.some((s) => !s || s.startsWith('.') || s.endsWith('.lock'))) {
    return false;
  }
  return true;
}

export function assertValidGitRefName(branch: string): string {
  const trimmed = branch.trim();
  if (!isValidGitRefName(trimmed)) {
    throw new AutofixCiRefusal(
      'invalid_config',
      `Invalid git branch name "${trimmed}".`,
    );
  }
  return trimmed;
}

export function isValidRemoteName(remote: string): boolean {
  return VALID_REMOTE_NAME_RE.test(remote.trim());
}

export function assertValidRemoteName(remote: string): string {
  const trimmed = remote.trim();
  if (!isValidRemoteName(trimmed)) {
    throw new AutofixCiRefusal(
      'invalid_config',
      `Invalid git remote name "${trimmed}".`,
    );
  }
  return trimmed;
}

/**
 * Refuses symlinked `.qwen` or `.qwen/tmp` ancestors so state, lock, log and
 * worktree writes can never be redirected outside the repository root.
 */
function assertSafeQwenTmpAncestors(realRoot: string): string {
  const qwenDir = resolve(realRoot, '.qwen');
  const expectedParent = resolve(qwenDir, 'tmp');
  for (const ancestor of [qwenDir, expectedParent]) {
    try {
      const st = lstatSync(ancestor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new AutofixCiRefusal(
          'worktree_untrusted',
          `Refusing symlinked or non-directory ancestor path: ${ancestor}`,
        );
      }
    } catch (err) {
      if (err instanceof AutofixCiRefusal) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  return expectedParent;
}

/**
 * Verifies a persisted worktree path stays strictly inside `<realRoot>/.qwen/tmp/`
 * with an `autofix-ci-` directory prefix and is not a symlink before any deletion.
 */
export function assertManagedWorktreePath(
  root: string,
  candidatePath: string,
): string {
  const realRoot = realpathSync.native(root);
  const expectedParent = assertSafeQwenTmpAncestors(realRoot);
  const resolvedCandidate = resolve(candidatePath);
  const requiredPrefix = `${expectedParent}${sep}autofix-ci-`;
  if (!resolvedCandidate.startsWith(requiredPrefix)) {
    throw new AutofixCiRefusal(
      'worktree_untrusted',
      `Refusing to touch worktree path outside .qwen/tmp/autofix-ci-*: ${candidatePath}`,
    );
  }
  // Ensure no nested path traversal beneath the managed directory.
  const rel = resolvedCandidate.slice(expectedParent.length + 1);
  if (rel.includes(sep) || rel.includes('/')) {
    throw new AutofixCiRefusal(
      'worktree_untrusted',
      `Refusing nested worktree path: ${candidatePath}`,
    );
  }
  try {
    const st = lstatSync(resolvedCandidate);
    if (st.isSymbolicLink()) {
      throw new AutofixCiRefusal(
        'worktree_untrusted',
        `Refusing symlink worktree path: ${candidatePath}`,
      );
    }
  } catch (err) {
    if (err instanceof AutofixCiRefusal) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  return resolvedCandidate;
}

export function branchSlug(branch: string): string {
  const cleaned = branch
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = createHash('sha256')
    .update(branch.trim())
    .digest('hex')
    .slice(0, 6);
  return `${cleaned || 'branch'}-${hash}`;
}

export function autofixCiPaths(root: string, branch: string): AutofixCiPaths {
  const realRoot = realpathSync.native(root);
  const tmpDir = assertSafeQwenTmpAncestors(realRoot);
  const slug = branchSlug(branch);
  return {
    root: realRoot,
    tmpDir,
    slug,
    statePath: join(tmpDir, `autofix-ci-${slug}-state.json`),
    lockPath: join(tmpDir, `autofix-ci-${slug}.lock`),
    briefPath: join(tmpDir, `autofix-ci-${slug}-brief.md`),
    logPath: join(tmpDir, `autofix-ci-${slug}-ci.log`),
  };
}

export function worktreePathForSignature(
  paths: AutofixCiPaths,
  sig12: string,
): string {
  const safeSig = sig12.replace(/[^a-f0-9]/gi, '').slice(0, 8) || 'unknown';
  return join(paths.tmpDir, `autofix-ci-${paths.slug}-${safeSig}`);
}

/**
 * Resolves the selected checkout's own workspace root without following the
 * shared Git common directory back to a primary checkout. Daemon routes use
 * this so settings/state of a trusted linked worktree stay inside that
 * worktree and can never read or write the primary checkout's `.qwen/`.
 */
export function resolveWorkspaceRoot(cwd?: string): string {
  const target = cwd ? resolve(cwd) : process.cwd();
  const top = gitOpt('-C', target, 'rev-parse', '--show-toplevel');
  if (top) return realpathSync.native(top);
  throw new AutofixCiRefusal(
    'not_git_repo',
    `Directory is not inside a Git repository: ${target}`,
  );
}

export function readRegularJsonFile(filePath: string): unknown | null {
  const raw = readRegularTextFile(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function stringList(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseMode(value: unknown, fallback: CiGuardMode): CiGuardMode {
  if (
    value === 'triage_only' ||
    value === 'draft_pr' ||
    value === 'draft_pr_and_watch'
  ) {
    return value;
  }
  return fallback;
}

function parseFixStrategy(
  value: unknown,
  fallback: CiGuardFixStrategy,
): CiGuardFixStrategy {
  if (
    value === 'fix_or_revert' ||
    value === 'fix_only' ||
    value === 'revert_only'
  ) {
    return value;
  }
  return fallback;
}

function readRegularTextFile(filePath: string): string | null {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | NO_FOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_STATE_BYTES) return null;
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function expandQwenHome(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return join(homedir(), '.qwen');
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

export function parseSettingsJsonObject(
  raw: string,
): Record<string, unknown> | null {
  try {
    return parseJsoncObject(raw);
  } catch {
    return null;
  }
}

function readSettingsCiGuardBlock(
  settingsPath: string,
): Record<string, unknown> | null {
  const raw = readRegularTextFile(settingsPath);
  if (raw === null) return null;
  const block = parseSettingsJsonObject(raw)?.['ciGuard'];
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    return null;
  }
  return block as Record<string, unknown>;
}

function readTrustLayerRaw(settingsPath: string): {
  raw?: string;
  missing?: true;
  error?: true;
} {
  try {
    const st = statSync(settingsPath);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return { error: true };
    return { raw: readFileSync(settingsPath, 'utf8') };
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { missing: true }
      : { error: true };
  }
}

function folderTrustLayer(
  settingsPath: string,
  scope: 'System' | 'User' | 'SystemDefaults',
): { value?: boolean; error?: true } {
  const read = readTrustLayerRaw(settingsPath);
  if (read.error) return { error: true };
  if (read.missing) return {};
  const parsed = parseSettingsJsonObject(read.raw!);
  if (!parsed) return { error: true };
  const settings = v1ToV2Migration.shouldMigrate(parsed)
    ? (v1ToV2Migration.migrate(parsed, scope).settings as Record<
        string,
        unknown
      >)
    : parsed;
  if (!('security' in settings)) return {};
  const security = settings['security'];
  if (!security || typeof security !== 'object' || Array.isArray(security)) {
    return { error: true };
  }
  if (!('folderTrust' in security)) return {};
  const folderTrust = (security as Record<string, unknown>)['folderTrust'];
  if (
    !folderTrust ||
    typeof folderTrust !== 'object' ||
    Array.isArray(folderTrust)
  ) {
    return { error: true };
  }
  if (!('enabled' in folderTrust)) return {};
  const enabled = (folderTrust as Record<string, unknown>)['enabled'];
  return typeof enabled === 'boolean' ? { value: enabled } : { error: true };
}

function isWorkspaceCiGuardConfigTrusted(root: string): boolean {
  try {
    const userSettingsPath = join(
      expandQwenHome(process.env['QWEN_HOME']),
      'settings.json',
    );
    const system = folderTrustLayer(getSystemSettingsPath(), 'System');
    const user = folderTrustLayer(userSettingsPath, 'User');
    const defaults = folderTrustLayer(
      getSystemDefaultsPath(),
      'SystemDefaults',
    );
    if (system.error || user.error || defaults.error) return false;
    const enabled = system.value ?? user.value ?? defaults.value ?? false;
    if (!enabled) return true;
    const folders = loadTrustedFoldersFresh();
    if (folders.errors.length > 0) return false;
    const trusted = new LoadedTrustedFolders(
      {
        path: getTrustedFoldersPath(),
        config: { ...folders.user.config },
      },
      [],
    );
    return trusted.isPathTrusted(root) === true;
  } catch {
    return false;
  }
}

/**
 * Loads effective `ciGuard` configuration from user settings (`~/.qwen/settings.json`),
 * workspace settings (`<root>/.qwen/settings.json`), and explicit CLI/runtime overrides.
 * Applies hard safety clamps so untrusted workspace config cannot silently weaken core limits.
 */
export function loadCiGuardConfig(
  root: string,
  overrides: Partial<CiGuardConfig> = {},
): CiGuardConfig {
  const qwenHome = expandQwenHome(process.env['QWEN_HOME']);
  const userBlock = readSettingsCiGuardBlock(join(qwenHome, 'settings.json'));
  let workspaceBlock = readSettingsCiGuardBlock(
    join(root, '.qwen', 'settings.json'),
  );
  if (workspaceBlock !== null && !isWorkspaceCiGuardConfigTrusted(root)) {
    workspaceBlock = null;
  }

  const merged: Record<string, unknown> = {
    ...(userBlock ?? {}),
    ...(workspaceBlock ?? {}),
    ...overrides,
  };

  // Security: workspace config may tighten or append protectedPaths, never remove
  // the user/default protected paths unless explicitly set at operator/user scope
  // or via explicit CLI override.
  const userProtected =
    userBlock && Array.isArray(userBlock['protectedPaths'])
      ? stringList(userBlock['protectedPaths'], DEFAULT_PROTECTED_PATHS)
      : [...DEFAULT_PROTECTED_PATHS];
  const workspaceProtected =
    workspaceBlock && Array.isArray(workspaceBlock['protectedPaths'])
      ? stringList(workspaceBlock['protectedPaths'], [])
      : [];
  const effectiveProtected =
    overrides.protectedPaths !== undefined
      ? stringList(overrides.protectedPaths, [])
      : [...new Set([...userProtected, ...workspaceProtected])];

  // Security: workspace config may tighten numeric safety limits (lower diff
  // budgets/concurrency or slower poll interval), never weaken explicit limits
  // configured at user scope unless overridden directly by CLI/runtime caller.
  const clampCeiling = (
    key: 'maxOpenFixPrs' | 'maxChangedFiles' | 'maxNetLines',
    fallback: number,
    min: number,
    max: number,
  ): number => {
    const effective = clampInt(merged[key], fallback, min, max);
    if (overrides[key] !== undefined) return effective;
    const userRaw = userBlock?.[key];
    if (typeof userRaw === 'number' && Number.isFinite(userRaw)) {
      return Math.min(effective, clampInt(userRaw, fallback, min, max));
    }
    return effective;
  };
  const effectivePollInterval = (() => {
    const effective = clampInt(
      merged['pollIntervalMinutes'],
      DEFAULT_CI_GUARD_CONFIG.pollIntervalMinutes,
      CI_GUARD_LIMITS.minPollIntervalMinutes,
      CI_GUARD_LIMITS.maxPollIntervalMinutes,
    );
    if (overrides.pollIntervalMinutes !== undefined) return effective;
    const userRaw = userBlock?.['pollIntervalMinutes'];
    if (typeof userRaw === 'number' && Number.isFinite(userRaw)) {
      return Math.max(
        effective,
        clampInt(
          userRaw,
          DEFAULT_CI_GUARD_CONFIG.pollIntervalMinutes,
          CI_GUARD_LIMITS.minPollIntervalMinutes,
          CI_GUARD_LIMITS.maxPollIntervalMinutes,
        ),
      );
    }
    return effective;
  })();

  return {
    enabled:
      typeof merged['enabled'] === 'boolean'
        ? merged['enabled']
        : DEFAULT_CI_GUARD_CONFIG.enabled,
    branch:
      typeof merged['branch'] === 'string'
        ? merged['branch'].trim()
        : DEFAULT_CI_GUARD_CONFIG.branch,
    workflows: stringList(
      merged['workflows'],
      DEFAULT_CI_GUARD_CONFIG.workflows,
    ),
    ignoreWorkflows: stringList(
      merged['ignoreWorkflows'],
      DEFAULT_CI_GUARD_CONFIG.ignoreWorkflows,
    ),
    pollIntervalMinutes: effectivePollInterval,
    mode: parseMode(merged['mode'], DEFAULT_CI_GUARD_CONFIG.mode),
    fixStrategy: parseFixStrategy(
      merged['fixStrategy'],
      DEFAULT_CI_GUARD_CONFIG.fixStrategy,
    ),
    maxOpenFixPrs: clampCeiling(
      'maxOpenFixPrs',
      DEFAULT_CI_GUARD_CONFIG.maxOpenFixPrs,
      CI_GUARD_LIMITS.minMaxOpenFixPrs,
      CI_GUARD_LIMITS.maxMaxOpenFixPrs,
    ),
    maxChangedFiles: clampCeiling(
      'maxChangedFiles',
      DEFAULT_CI_GUARD_CONFIG.maxChangedFiles,
      CI_GUARD_LIMITS.minMaxChangedFiles,
      CI_GUARD_LIMITS.maxMaxChangedFiles,
    ),
    maxNetLines: clampCeiling(
      'maxNetLines',
      DEFAULT_CI_GUARD_CONFIG.maxNetLines,
      CI_GUARD_LIMITS.minMaxNetLines,
      CI_GUARD_LIMITS.maxMaxNetLines,
    ),
    protectedPaths: effectiveProtected,
    autoRerunInfra:
      typeof merged['autoRerunInfra'] === 'boolean'
        ? merged['autoRerunInfra']
        : DEFAULT_CI_GUARD_CONFIG.autoRerunInfra,
    infraFailurePatterns: stringList(
      merged['infraFailurePatterns'],
      DEFAULT_CI_GUARD_CONFIG.infraFailurePatterns,
    ),
    pushRemote:
      typeof merged['pushRemote'] === 'string' && merged['pushRemote'].trim()
        ? merged['pushRemote'].trim()
        : DEFAULT_CI_GUARD_CONFIG.pushRemote,
    closeStaleDraftOnGreen:
      typeof merged['closeStaleDraftOnGreen'] === 'boolean'
        ? merged['closeStaleDraftOnGreen']
        : DEFAULT_CI_GUARD_CONFIG.closeStaleDraftOnGreen,
  };
}

export function readCiState(statePath: string): AutofixCiState | null {
  const raw = readRegularJsonFile(statePath);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj['version'] !== 1) return null;
  if (
    typeof obj['host'] !== 'string' ||
    typeof obj['owner'] !== 'string' ||
    typeof obj['repo'] !== 'string' ||
    typeof obj['branch'] !== 'string'
  ) {
    return null;
  }
  return {
    version: 1,
    host: obj['host'],
    owner: obj['owner'],
    repo: obj['repo'],
    branch: obj['branch'],
    remote: typeof obj['remote'] === 'string' ? obj['remote'] : 'origin',
    lastProbe: obj['lastProbe'] as AutofixCiState['lastProbe'],
    activeWorktree: obj['activeWorktree'] as AutofixCiState['activeWorktree'],
    rerunRunIds: Array.isArray(obj['rerunRunIds'])
      ? (obj['rerunRunIds'] as number[]).filter(
          (id) => typeof id === 'number' && Number.isSafeInteger(id),
        )
      : [],
    attempts: Array.isArray(obj['attempts'])
      ? (obj['attempts'] as AutofixCiState['attempts'])
      : [],
    openFixPrs: Array.isArray(obj['openFixPrs'])
      ? (obj['openFixPrs'] as AutofixCiState['openFixPrs'])
      : [],
  };
}

export function readCiStateForRepo(
  statePath: string,
  identity: Pick<ResolvedGitHubRepo, 'host' | 'owner' | 'repo'>,
  branch: string,
): AutofixCiState | null {
  const state = readCiState(statePath);
  if (
    state &&
    state.host === identity.host &&
    state.owner === identity.owner &&
    state.repo === identity.repo &&
    state.branch === branch
  ) {
    return state;
  }
  return null;
}

export function writeCiState(statePath: string, state: AutofixCiState): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const capped: AutofixCiState = {
    ...state,
    rerunRunIds: state.rerunRunIds.slice(-100),
    attempts: state.attempts.slice(-50),
    openFixPrs: state.openFixPrs.slice(-20),
  };
  atomicWriteFileSync(statePath, `${JSON.stringify(capped, null, 2)}\n`, {
    noFollow: true,
  });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function pidNamespace(): string | null {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

interface CiLockToken {
  pid: number;
  ns: string | null;
  at: number;
  id: string;
}

function ciLockIsStale(raw: string, mtimeMs: number): boolean {
  let token: Partial<CiLockToken> | null = null;
  try {
    token = JSON.parse(raw) as Partial<CiLockToken>;
  } catch {
    // Unreadable: judged by age alone.
  }
  const at = typeof token?.at === 'number' ? token.at : mtimeMs;
  if (Date.now() - at > STALE_LOCK_MS) return true;
  // A pid only identifies a live process inside its own pid namespace.
  if (!token || token.ns !== pidNamespace()) return false;
  return typeof token.pid === 'number' && !isProcessAlive(token.pid);
}

export async function withCiGuardLock<T>(
  paths: AutofixCiPaths,
  fn: () => T | Promise<T>,
): Promise<T> {
  mkdirSync(paths.tmpDir, { recursive: true });
  const token = JSON.stringify({
    pid: process.pid,
    ns: pidNamespace(),
    at: Date.now(),
    id: randomUUID(),
  } satisfies CiLockToken);
  let acquired = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(
        paths.lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, token);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      let held = '';
      let mtimeMs = Date.now();
      try {
        const st = lstatSync(paths.lockPath);
        if (st.isSymbolicLink()) {
          try {
            unlinkSync(paths.lockPath);
          } catch {
            // Raced.
          }
          continue;
        }
        mtimeMs = st.mtimeMs;
        held = readRegularTextFile(paths.lockPath) ?? '';
      } catch {
        continue; // Released meanwhile.
      }
      if (ciLockIsStale(held, mtimeMs)) {
        // Only break the exact stale token we judged; a fresh lock that
        // replaced it meanwhile must stay untouched.
        try {
          const current = readRegularTextFile(paths.lockPath);
          if (current === held) unlinkSync(paths.lockPath);
        } catch {
          // Another process raced to remove or replace it.
        }
        continue;
      }
      throw new AutofixCiRefusal(
        'busy',
        `Another autofix-ci operation holds the lock at ${paths.lockPath}`,
      );
    }
  }
  if (!acquired) {
    throw new AutofixCiRefusal(
      'busy',
      `Could not acquire autofix-ci lock at ${paths.lockPath}`,
    );
  }
  try {
    return await fn();
  } finally {
    try {
      if (readRegularTextFile(paths.lockPath) === token) {
        unlinkSync(paths.lockPath);
      }
    } catch {
      // Already gone or replaced.
    }
  }
}

export interface ResolvedGitHubRepo {
  host: string;
  owner: string;
  repo: string;
  remote: string;
}

export function parseGitHubRemoteUrl(
  remoteUrl: string,
): { host: string; owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  // SSH SCP-like: git@github.com:owner/repo.git
  const scp =
    /^(?:[^@\s]+@)?([^:/\s]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(
      trimmed,
    );
  if (scp) {
    const host = normalizeGhHostForUrl(scp[1]!);
    const ownerRepo = `${scp[2]!}/${scp[3]!}`;
    if (HOSTNAME_RE.test(host) && isOwnerRepo(ownerRepo)) {
      return { host, owner: scp[2]!, repo: scp[3]! };
    }
  }
  // HTTPS / SSH URL: https://github.com/owner/repo.git
  try {
    const url = new URL(trimmed);
    const hostPart =
      (url.protocol === 'http:' || url.protocol === 'https:') && url.port
        ? `${url.hostname}:${url.port}`
        : url.hostname;
    const host = normalizeGhHostForUrl(hostPart);
    const segments = url.pathname
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '')
      .split('/');
    if (segments.length === 2) {
      const ownerRepo = `${segments[0]!}/${segments[1]!}`;
      if (HOSTNAME_RE.test(host) && isOwnerRepo(ownerRepo)) {
        return { host, owner: segments[0]!, repo: segments[1]! };
      }
    }
  } catch {
    // Not a parseable URL.
  }
  return null;
}

export function resolveGitHubRepo(
  root: string,
  opts: { repo?: string; host?: string } = {},
): ResolvedGitHubRepo {
  const existingRemotes = listGitRemotes(root);
  const preferred = ['upstream', 'origin'].filter((name) =>
    existingRemotes.includes(name),
  );
  const remoteCandidates = [
    ...preferred,
    ...existingRemotes.filter((name) => !preferred.includes(name)),
  ];
  let matchedRemote = remoteCandidates[0] ?? 'origin';
  let fromRemote: { host: string; owner: string; repo: string } | null = null;
  for (const name of remoteCandidates) {
    const url = gitOpt('-C', root, 'remote', 'get-url', name);
    if (!url) continue;
    const parsed = parseGitHubRemoteUrl(url);
    if (parsed) {
      matchedRemote = name;
      fromRemote = parsed;
      break;
    }
  }

  if (opts.repo) {
    if (!isOwnerRepo(opts.repo)) {
      throw new AutofixCiRefusal(
        'invalid_config',
        `Invalid --repo value "${opts.repo}"; expected owner/repo`,
      );
    }
    const [owner, repo] = opts.repo.split('/') as [string, string];
    const host = opts.host
      ? normalizeGhHostForUrl(opts.host)
      : (fromRemote?.host ?? 'github.com');
    if (!HOSTNAME_RE.test(host)) {
      throw new AutofixCiRefusal(
        'invalid_config',
        `Invalid --host "${opts.host}"`,
      );
    }
    return { host, owner, repo, remote: matchedRemote };
  }

  if (!fromRemote) {
    throw new AutofixCiRefusal(
      'invalid_config',
      'Could not resolve GitHub owner/repo from git remotes; pass --repo owner/repo',
    );
  }
  const host = opts.host ? normalizeGhHostForUrl(opts.host) : fromRemote.host;
  if (!HOSTNAME_RE.test(host)) {
    throw new AutofixCiRefusal(
      'invalid_config',
      `Invalid --host "${opts.host}"`,
    );
  }
  return {
    host,
    owner: fromRemote.owner,
    repo: fromRemote.repo,
    remote: matchedRemote,
  };
}

export function detectLocalDefaultBranch(
  root: string,
  remote: string,
): string | null {
  const sym = gitOpt(
    '-C',
    root,
    'symbolic-ref',
    '--quiet',
    '--short',
    `refs/remotes/${remote}/HEAD`,
  );
  if (sym && sym.startsWith(`${remote}/`)) {
    return sym.slice(remote.length + 1);
  }
  return null;
}

export function listGitRemotes(root: string): string[] {
  const raw = gitOpt('-C', root, 'remote');
  if (!raw) return [];
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}
