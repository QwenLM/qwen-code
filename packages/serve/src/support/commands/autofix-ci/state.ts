/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import {
  HOSTNAME_RE,
  normalizeGhHostForUrl,
} from '../review/lib/gh-hostname.js';
import { isOwnerRepo } from '../review/lib/gh-owner-repo.js';
import { gitOpt } from '../review/lib/git.js';
import { isValidRefName } from '@qwen-code/qwen-code-core/utils/gitDirect.js';
import { isValidRemoteName as isValidCoreRemoteName } from '@qwen-code/qwen-code-core/utils/git-remotes.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '@qwen-code/settings/config/settings.js';
import {
  getTrustFileDecisionBelowIdeRoot,
  getTrustedFoldersPath,
  loadTrustedFoldersFresh,
  LoadedTrustedFolders,
} from '@qwen-code/settings/config/trustedFolders.js';
import { v1ToV2Migration } from '@qwen-code/settings/config/migration/versions/v1-to-v2.js';
import {
  getGlobalQwenDirLite,
  spawnedEnvironmentView,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { resolveEnvVarsInObjectWithHooks } from '@qwen-code/qwen-code-core/envVarResolver';
import { parseJsoncObject } from '@qwen-code/settings/utils/jsonc-editor.js';
import { asGitNames, gitfilePointer } from '../autofix-pr/worktree.js';
import { AutofixCiRefusal } from './refusal.js';
import { isSafeCustomRegex } from './signature.js';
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
const NONBLOCK =
  typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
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

/**
 * Validates a git branch name with the core refname validator while disallowing
 * flag-like leading dashes and keeping the public 200-character limit.
 */
export function isValidGitRefName(branch: string): boolean {
  const trimmed = branch.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith('-')) return false;
  return isValidRefName(trimmed);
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
  const trimmed = remote.trim();
  if (!trimmed || trimmed.length > 200) return false;
  return isValidCoreRemoteName(trimmed);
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
function resolveRootFromGitDir(targetDir: string): {
  root?: string;
  problem?: string;
} {
  const dotGit = join(targetDir, '.git');
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st) return {};
  if (st.isSymbolicLink()) {
    return {
      problem: `${dotGit} is a symlink, not a git directory or gitfile`,
    };
  }
  if (st.isDirectory()) {
    try {
      const realGit = realpathSync.native(dotGit);
      const realTarget = realpathSync.native(targetDir);
      if (realGit !== join(realTarget, '.git')) {
        return { problem: `${dotGit} is not this checkout's git directory` };
      }
      if (!existsSync(join(realGit, 'HEAD'))) {
        return { problem: `${dotGit} is not a valid git directory` };
      }
      const commondirPath = join(realGit, 'commondir');
      if (existsSync(commondirPath)) {
        const commondirRaw = readRegularTextFile(commondirPath);
        if (
          commondirRaw === null ||
          asGitNames(realGit, commondirRaw.trim()) !== realGit
        ) {
          return {
            problem: `${dotGit} has a commondir redirect that is not itself`,
          };
        }
      }
    } catch (err) {
      return {
        problem: `${dotGit} cannot be resolved safely: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { root: realpathSync.native(targetDir) };
  }
  if (!st.isFile()) {
    return { problem: `${dotGit} is neither a gitfile nor a git directory` };
  }
  let pointer: string;
  try {
    const pointerText = readRegularTextFile(dotGit);
    const parsed = pointerText === null ? null : gitfilePointer(pointerText);
    if (typeof parsed !== 'string') {
      return { problem: `${dotGit} is not a gitfile git reads` };
    }
    pointer = parsed;
  } catch {
    return { problem: `${dotGit} is not a gitfile git reads` };
  }
  let entry: string;
  let worktreesDir: string;
  let commonDir: string;
  try {
    entry = asGitNames(targetDir, pointer);
    worktreesDir = dirname(entry);
    if (basename(worktreesDir) !== 'worktrees') {
      return {
        problem: `${dotGit} points to ${pointer}, not a clone's worktree admin entry`,
      };
    }
    commonDir = dirname(worktreesDir);
    const mainWorktree = dirname(commonDir);
    if (
      basename(commonDir) !== '.git' ||
      asGitNames(mainWorktree, '.git') !== realpathSync.native(commonDir)
    ) {
      return {
        problem: `${dotGit} points to ${pointer}, whose common git dir is not a clone's`,
      };
    }
    const backRaw = readRegularTextFile(join(entry, 'gitdir'));
    if (backRaw === null) {
      return {
        problem: `${dotGit} points to ${pointer}, whose admin entry cannot be read safely`,
      };
    }
    const back = backRaw.replace(/[\r\n]+$/, '');
    if (asGitNames(entry, back) !== realpathSync.native(dotGit)) {
      return {
        problem: `${dotGit} does not match the admin entry's back-pointer`,
      };
    }
    const commondirRaw = readRegularTextFile(join(entry, 'commondir'));
    if (
      commondirRaw === null ||
      asGitNames(entry, commondirRaw.trim()) !== realpathSync.native(commonDir)
    ) {
      return {
        problem: `${dotGit} points to ${pointer}, whose commondir does not match this clone's git directory`,
      };
    }
  } catch {
    return {
      problem: `${dotGit} points to ${pointer}, which cannot be validated`,
    };
  }
  return { root: realpathSync.native(targetDir) };
}

export function resolveWorkspaceRoot(cwd?: string): string {
  const target = cwd ? resolve(cwd) : process.cwd();
  let current: string;
  try {
    current = realpathSync.native(target);
  } catch {
    throw new AutofixCiRefusal(
      'not_git_repo',
      `Directory is not inside a Git repository: ${target}`,
    );
  }
  for (;;) {
    const resolved = resolveRootFromGitDir(current);
    if (resolved.problem) {
      throw new AutofixCiRefusal('worktree_untrusted', resolved.problem);
    }
    if (resolved.root) return resolved.root;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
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
    fd = openSync(filePath, constants.O_RDONLY | NO_FOLLOW | NONBLOCK);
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
  return getGlobalQwenDirLite({ QWEN_HOME: raw });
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

interface OperatorCiGuardLayer {
  block: Record<string, unknown> | null;
  error: boolean;
}

function resolveCiGuardEnv(
  parsed: Record<string, unknown>,
  env: Readonly<NodeJS.ProcessEnv> | undefined,
): Record<string, unknown> {
  try {
    return resolveEnvVarsInObjectWithHooks(
      structuredClone(parsed),
      env !== undefined ? spawnedEnvironmentView(env) : undefined,
      { processEnvFallback: env === undefined },
    );
  } catch {
    return parsed;
  }
}

const CI_GUARD_BOOLEAN_FIELDS = [
  'enabled',
  'autoRerunInfra',
  'closeStaleDraftOnGreen',
] as const;
const CI_GUARD_INTEGER_FIELDS = [
  'pollIntervalMinutes',
  'maxOpenFixPrs',
  'maxChangedFiles',
  'maxNetLines',
] as const;

function coerceCiGuardEnvValues(
  block: Record<string, unknown>,
  strict: boolean,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = { ...block };
  for (const key of CI_GUARD_BOOLEAN_FIELDS) {
    const value = out[key];
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true') out[key] = true;
      else if (normalized === 'false') out[key] = false;
      else if (strict) return null;
    } else if (strict && value !== undefined && typeof value !== 'boolean') {
      return null;
    }
  }
  for (const key of CI_GUARD_INTEGER_FIELDS) {
    const value = out[key];
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      out[key] = Number.parseInt(value.trim(), 10);
    } else if (strict && value !== undefined && typeof value !== 'number') {
      return null;
    }
  }
  return out;
}

function readOperatorCiGuardLayer(
  settingsPath: string,
  env: Readonly<NodeJS.ProcessEnv> | undefined,
): OperatorCiGuardLayer {
  const read = readTrustLayerRaw(settingsPath);
  if (read.error) return { block: null, error: true };
  if (read.missing) return { block: null, error: false };
  const parsed = parseSettingsJsonObject(read.raw!);
  if (!parsed) return { block: null, error: true };
  const rawBlock = resolveCiGuardEnv(parsed, env)['ciGuard'];
  if (rawBlock === undefined) return { block: null, error: false };
  if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) {
    return { block: null, error: true };
  }
  const block = coerceCiGuardEnvValues(
    rawBlock as Record<string, unknown>,
    true,
  );
  if (!block) return { block: null, error: true };
  return { block, error: false };
}

const FAIL_CLOSED_OPERATOR_CI_GUARD: Record<string, unknown> = {
  enabled: false,
  mode: 'triage_only',
  fixStrategy: 'fix_only',
  maxOpenFixPrs: 1,
  maxChangedFiles: 1,
  maxNetLines: 1,
};

function readWorkspaceCiGuardBlock(
  root: string,
  env: Readonly<NodeJS.ProcessEnv> | undefined,
): Record<string, unknown> | null {
  const qwenDir = join(root, '.qwen');
  try {
    const st = lstatSync(qwenDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch {
    return null;
  }
  const raw = readRegularTextFile(join(qwenDir, 'settings.json'));
  if (raw === null) return null;
  const parsed = parseSettingsJsonObject(raw);
  if (!parsed) return null;
  const rawBlock = resolveCiGuardEnv(parsed, env)['ciGuard'];
  if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) {
    return null;
  }
  return coerceCiGuardEnvValues(rawBlock as Record<string, unknown>, false);
}

function readTrustLayerRaw(settingsPath: string): {
  raw?: string;
  missing?: true;
  error?: true;
} {
  try {
    lstatSync(settingsPath);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { missing: true }
      : { error: true };
  }
  try {
    const st = statSync(settingsPath);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return { error: true };
    return { raw: readFileSync(settingsPath, 'utf8') };
  } catch {
    return { error: true };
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

function isWorkspaceCiGuardConfigTrusted(
  root: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): boolean {
  try {
    const userSettingsPath = join(
      expandQwenHome(env['QWEN_HOME']),
      'settings.json',
    );
    const system = folderTrustLayer(getSystemSettingsPath(env), 'System');
    const user = folderTrustLayer(userSettingsPath, 'User');
    const defaults = folderTrustLayer(
      getSystemDefaultsPath(env),
      'SystemDefaults',
    );
    if (system.error || user.error || defaults.error) return false;
    const enabled = system.value ?? user.value ?? defaults.value ?? false;
    if (!enabled) return true;
    const folders = loadTrustedFoldersFresh();
    const ideScope = ideContextStore.getWorkspaceTrustScope(root);
    if (folders.errors.length > 0) {
      return Boolean(
        ideScope &&
          (ideScope.root === undefined || ideScope.root === root) &&
          ideScope.isTrusted,
      );
    }
    const trustConfig = { ...folders.user.config };
    if (ideScope) {
      const fileDecision = getTrustFileDecisionBelowIdeRoot(
        { security: { folderTrust: { enabled } } } as Parameters<
          typeof getTrustFileDecisionBelowIdeRoot
        >[0],
        root,
        ideScope.root,
        trustConfig,
      );
      if (fileDecision !== undefined) return fileDecision;
      return ideScope.isTrusted;
    }
    const trusted = new LoadedTrustedFolders(
      {
        path: getTrustedFoldersPath(),
        config: trustConfig,
      },
      [],
    );
    return trusted.isPathTrusted(root) === true;
  } catch {
    return false;
  }
}

export function isOperatorCiGuardEnabledLockedOff(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): boolean {
  const qwenHome = expandQwenHome(env['QWEN_HOME']);
  const layers = [
    readOperatorCiGuardLayer(getSystemDefaultsPath(env), env),
    readOperatorCiGuardLayer(join(qwenHome, 'settings.json'), env),
    readOperatorCiGuardLayer(getSystemSettingsPath(env), env),
  ];
  if (layers.some((layer) => layer.error)) return true;
  const merged = {
    ...(layers[0]?.block ?? {}),
    ...(layers[1]?.block ?? {}),
    ...(layers[2]?.block ?? {}),
  };
  return merged['enabled'] === false;
}

const MODE_RANK: Record<CiGuardMode, number> = {
  triage_only: 0,
  draft_pr: 1,
  draft_pr_and_watch: 2,
};

/**
 * Loads effective `ciGuard` configuration from system defaults, user settings
 * (`~/.qwen/settings.json`), system settings, workspace settings
 * (`<root>/.qwen/settings.json`), and explicit CLI/runtime overrides.
 * Applies hard safety clamps so workspace config cannot weaken explicit
 * operator limits or bypass folder trust.
 */
export function loadCiGuardConfig(
  root: string,
  overrides: Partial<CiGuardConfig> = {},
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): CiGuardConfig {
  const qwenHome = expandQwenHome(env['QWEN_HOME']);
  const layers = [
    readOperatorCiGuardLayer(getSystemDefaultsPath(env), env),
    readOperatorCiGuardLayer(join(qwenHome, 'settings.json'), env),
    readOperatorCiGuardLayer(getSystemSettingsPath(env), env),
  ];
  if (layers.some((layer) => layer.error)) {
    layers.push({ block: FAIL_CLOSED_OPERATOR_CI_GUARD, error: false });
  }
  const defaultsBlock = layers[0]!.block;
  const userBlock = layers[1]!.block;
  const systemBlock = layers[2]!.block;
  const failClosedBlock = layers[3]?.block ?? null;
  const operatorBlock: Record<string, unknown> | null =
    defaultsBlock || userBlock || systemBlock || failClosedBlock
      ? {
          ...(defaultsBlock ?? {}),
          ...(userBlock ?? {}),
          ...(systemBlock ?? {}),
          ...(failClosedBlock ?? {}),
        }
      : null;

  let workspaceBlock = readWorkspaceCiGuardBlock(root, env);
  if (workspaceBlock !== null && !isWorkspaceCiGuardConfigTrusted(root, env)) {
    workspaceBlock = null;
  }

  const merged: Record<string, unknown> = {
    ...(operatorBlock ?? {}),
    ...(workspaceBlock ?? {}),
    ...overrides,
  };

  const userProtected =
    operatorBlock && Array.isArray(operatorBlock['protectedPaths'])
      ? stringList(operatorBlock['protectedPaths'], DEFAULT_PROTECTED_PATHS)
      : [...DEFAULT_PROTECTED_PATHS];
  const workspaceProtected =
    workspaceBlock && Array.isArray(workspaceBlock['protectedPaths'])
      ? stringList(workspaceBlock['protectedPaths'], [])
      : [];
  const effectiveProtected =
    overrides.protectedPaths !== undefined
      ? stringList(overrides.protectedPaths, [])
      : [...new Set([...userProtected, ...workspaceProtected])];

  const clampCeiling = (
    key: 'maxOpenFixPrs' | 'maxChangedFiles' | 'maxNetLines',
    fallback: number,
    min: number,
    max: number,
  ): number => {
    const effective = clampInt(merged[key], fallback, min, max);
    if (overrides[key] !== undefined) return effective;
    const opRaw = operatorBlock?.[key];
    if (typeof opRaw === 'number' && Number.isFinite(opRaw)) {
      return Math.min(effective, clampInt(opRaw, fallback, min, max));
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
    const opRaw = operatorBlock?.['pollIntervalMinutes'];
    if (typeof opRaw === 'number' && Number.isFinite(opRaw)) {
      return Math.max(
        effective,
        clampInt(
          opRaw,
          DEFAULT_CI_GUARD_CONFIG.pollIntervalMinutes,
          CI_GUARD_LIMITS.minPollIntervalMinutes,
          CI_GUARD_LIMITS.maxPollIntervalMinutes,
        ),
      );
    }
    return effective;
  })();

  const effectiveEnabled = (() => {
    if (overrides.enabled !== undefined) return overrides.enabled;
    if (operatorBlock?.['enabled'] === false) return false;
    return typeof merged['enabled'] === 'boolean'
      ? merged['enabled']
      : DEFAULT_CI_GUARD_CONFIG.enabled;
  })();

  const effectiveMode = (() => {
    const chosen = parseMode(merged['mode'], DEFAULT_CI_GUARD_CONFIG.mode);
    if (overrides.mode !== undefined) return chosen;
    const opRaw = operatorBlock?.['mode'];
    if (
      opRaw === 'triage_only' ||
      opRaw === 'draft_pr' ||
      opRaw === 'draft_pr_and_watch'
    ) {
      return MODE_RANK[chosen] <= MODE_RANK[opRaw] ? chosen : opRaw;
    }
    return chosen;
  })();

  const effectiveFixStrategy = (() => {
    const chosen = parseFixStrategy(
      merged['fixStrategy'],
      DEFAULT_CI_GUARD_CONFIG.fixStrategy,
    );
    if (overrides.fixStrategy !== undefined) return chosen;
    const opRaw = operatorBlock?.['fixStrategy'];
    if (opRaw === 'fix_only' || opRaw === 'revert_only') return opRaw;
    return chosen;
  })();

  const effectiveWorkflows = (() => {
    if (overrides.workflows !== undefined) {
      return stringList(overrides.workflows, DEFAULT_CI_GUARD_CONFIG.workflows);
    }
    const opList = stringList(operatorBlock?.['workflows'], []);
    const wsList = stringList(workspaceBlock?.['workflows'], []);
    if (opList.length === 0) return wsList;
    if (wsList.length === 0) return opList;
    const opSet = new Set(opList.map((w) => w.toLowerCase()));
    const narrowed = wsList.filter((w) => opSet.has(w.toLowerCase()));
    return narrowed.length > 0 ? narrowed : opList;
  })();

  const effectiveIgnoreWorkflows = (() => {
    if (overrides.ignoreWorkflows !== undefined) {
      return stringList(
        overrides.ignoreWorkflows,
        DEFAULT_CI_GUARD_CONFIG.ignoreWorkflows,
      );
    }
    const opIgnored = stringList(operatorBlock?.['ignoreWorkflows'], []);
    const opList = stringList(operatorBlock?.['workflows'], []).map((w) =>
      w.toLowerCase(),
    );
    const opSet = new Set(opList);
    const wsIgnored = stringList(workspaceBlock?.['ignoreWorkflows'], []);
    const clampedWsIgnored =
      opList.length > 0
        ? wsIgnored.filter((workflow) => opSet.has(workflow.toLowerCase()))
        : wsIgnored;
    return [...new Set([...opIgnored, ...clampedWsIgnored])];
  })();

  const effectiveAutoRerun = (() => {
    if (overrides.autoRerunInfra !== undefined) return overrides.autoRerunInfra;
    if (operatorBlock?.['autoRerunInfra'] === false) return false;
    return typeof merged['autoRerunInfra'] === 'boolean'
      ? merged['autoRerunInfra']
      : DEFAULT_CI_GUARD_CONFIG.autoRerunInfra;
  })();

  const effectiveCloseStale = (() => {
    if (overrides.closeStaleDraftOnGreen !== undefined) {
      return overrides.closeStaleDraftOnGreen;
    }
    if (operatorBlock?.['closeStaleDraftOnGreen'] === false) return false;
    return typeof merged['closeStaleDraftOnGreen'] === 'boolean'
      ? merged['closeStaleDraftOnGreen']
      : DEFAULT_CI_GUARD_CONFIG.closeStaleDraftOnGreen;
  })();

  const effectivePushRemote = (() => {
    if (overrides.pushRemote !== undefined) {
      return overrides.pushRemote.trim() || DEFAULT_CI_GUARD_CONFIG.pushRemote;
    }
    const opRemote =
      typeof operatorBlock?.['pushRemote'] === 'string'
        ? operatorBlock['pushRemote'].trim()
        : '';
    if (opRemote && opRemote !== 'auto') return opRemote;
    return typeof merged['pushRemote'] === 'string' &&
      merged['pushRemote'].trim()
      ? merged['pushRemote'].trim()
      : DEFAULT_CI_GUARD_CONFIG.pushRemote;
  })();

  const effectiveBranch = (() => {
    if (overrides.branch !== undefined) return overrides.branch.trim();
    const opBranch =
      typeof operatorBlock?.['branch'] === 'string'
        ? operatorBlock['branch'].trim()
        : '';
    if (opBranch) return opBranch;
    return typeof merged['branch'] === 'string'
      ? merged['branch'].trim()
      : DEFAULT_CI_GUARD_CONFIG.branch;
  })();

  const effectiveInfraPatterns = (() => {
    if (overrides.infraFailurePatterns !== undefined) {
      return stringList(
        overrides.infraFailurePatterns,
        DEFAULT_CI_GUARD_CONFIG.infraFailurePatterns,
      );
    }
    const opPatterns = stringList(operatorBlock?.['infraFailurePatterns'], []);
    const wsPatterns = stringList(
      workspaceBlock?.['infraFailurePatterns'],
      [],
    ).filter((p) => isSafeCustomRegex(p));
    return [...new Set([...opPatterns, ...wsPatterns])];
  })();

  return {
    enabled: effectiveEnabled,
    branch: effectiveBranch,
    workflows: effectiveWorkflows,
    ignoreWorkflows: effectiveIgnoreWorkflows,
    pollIntervalMinutes: effectivePollInterval,
    mode: effectiveMode,
    fixStrategy: effectiveFixStrategy,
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
    autoRerunInfra: effectiveAutoRerun,
    infraFailurePatterns: effectiveInfraPatterns,
    pushRemote: effectivePushRemote,
    closeStaleDraftOnGreen: effectiveCloseStale,
  };
}

const GIT_SHA_HEX_RE = /^(?:[0-9a-f]{4,40}|[0-9a-f]{64})$/i;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function isValidGitSha(value: unknown): value is string {
  return typeof value === 'string' && GIT_SHA_HEX_RE.test(value);
}

function isValidProbeFailure(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const numeric = (key: string) =>
    typeof value[key] === 'number' && Number.isSafeInteger(value[key]);
  if (
    !numeric('runId') ||
    !numeric('runAttempt') ||
    typeof value['runUrl'] !== 'string' ||
    typeof value['workflowName'] !== 'string' ||
    (value['workflowId'] !== undefined && !numeric('workflowId')) ||
    (value['workflowPath'] !== undefined &&
      typeof value['workflowPath'] !== 'string') ||
    !isValidGitSha(value['headSha']) ||
    typeof value['signatureKey'] !== 'string' ||
    typeof value['sig12'] !== 'string' ||
    typeof value['allInfra'] !== 'boolean' ||
    !Array.isArray(value['failedJobs'])
  ) {
    return false;
  }
  return value['failedJobs'].every(
    (job) =>
      isPlainRecord(job) &&
      typeof job['id'] === 'number' &&
      Number.isSafeInteger(job['id']) &&
      typeof job['name'] === 'string' &&
      typeof job['conclusion'] === 'string' &&
      typeof job['failedStep'] === 'string' &&
      typeof job['htmlUrl'] === 'string' &&
      typeof job['infraMatched'] === 'boolean' &&
      Array.isArray(job['infraPatterns']) &&
      job['infraPatterns'].every((p) => typeof p === 'string') &&
      typeof job['locus'] === 'string',
  );
}

export function readCiState(statePath: string): AutofixCiState | null {
  const raw = readRegularJsonFile(statePath);
  if (!isPlainRecord(raw)) return null;
  const obj = raw;
  if (obj['version'] !== 1) return null;
  if (
    typeof obj['host'] !== 'string' ||
    typeof obj['owner'] !== 'string' ||
    typeof obj['repo'] !== 'string' ||
    typeof obj['branch'] !== 'string'
  ) {
    return null;
  }
  let lastProbe: AutofixCiState['lastProbe'];
  if (
    isPlainRecord(obj['lastProbe']) &&
    typeof obj['lastProbe']['action'] === 'string'
  ) {
    lastProbe = obj['lastProbe'] as unknown as NonNullable<
      AutofixCiState['lastProbe']
    >;
    const safeLastGreen = isValidGitSha(lastProbe.lastGreenSha)
      ? lastProbe.lastGreenSha
      : null;
    const safeTip = isValidGitSha(lastProbe.tipSha) ? lastProbe.tipSha : '';
    const validFailure =
      lastProbe.failure === undefined || isValidProbeFailure(lastProbe.failure);
    if (
      safeLastGreen !== lastProbe.lastGreenSha ||
      safeTip !== lastProbe.tipSha ||
      !validFailure
    ) {
      lastProbe = {
        ...lastProbe,
        lastGreenSha: safeLastGreen,
        tipSha: safeTip,
      };
      if (!validFailure) delete lastProbe.failure;
    }
  }
  let activeWorktree: AutofixCiState['activeWorktree'];
  if (isPlainRecord(obj['activeWorktree'])) {
    activeWorktree = obj['activeWorktree'] as unknown as NonNullable<
      AutofixCiState['activeWorktree']
    >;
    const validPositiveInt = (value: unknown): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
    if (
      typeof activeWorktree.path !== 'string' ||
      !isValidGitSha(activeWorktree.baseSha) ||
      typeof activeWorktree.sig12 !== 'string' ||
      typeof activeWorktree.signatureKey !== 'string' ||
      !validPositiveInt(activeWorktree.runId) ||
      typeof activeWorktree.runUrl !== 'string' ||
      typeof activeWorktree.workflowName !== 'string' ||
      (activeWorktree.workflowId !== undefined &&
        !validPositiveInt(activeWorktree.workflowId)) ||
      (activeWorktree.workflowPath !== undefined &&
        typeof activeWorktree.workflowPath !== 'string') ||
      typeof activeWorktree.briefPath !== 'string' ||
      typeof activeWorktree.logPath !== 'string' ||
      typeof activeWorktree.preparedAt !== 'string'
    ) {
      activeWorktree = undefined;
    } else if (
      activeWorktree.lastGreenSha !== null &&
      !isValidGitSha(activeWorktree.lastGreenSha)
    ) {
      activeWorktree = { ...activeWorktree, lastGreenSha: null };
    }
  }
  return {
    version: 1,
    host: obj['host'],
    owner: obj['owner'],
    repo: obj['repo'],
    branch: obj['branch'],
    remote: typeof obj['remote'] === 'string' ? obj['remote'] : 'origin',
    lastProbe,
    activeWorktree,
    rerunRunIds: Array.isArray(obj['rerunRunIds'])
      ? (obj['rerunRunIds'] as unknown[]).filter(
          (id): id is number =>
            typeof id === 'number' && Number.isSafeInteger(id),
        )
      : [],
    attempts: Array.isArray(obj['attempts'])
      ? (obj['attempts'] as unknown[]).filter(
          (entry): entry is AutofixCiState['attempts'][number] =>
            isPlainRecord(entry) &&
            typeof entry['sig12'] === 'string' &&
            typeof entry['at'] === 'string',
        )
      : [],
    openFixPrs: Array.isArray(obj['openFixPrs'])
      ? (obj['openFixPrs'] as unknown[]).filter(
          (entry): entry is AutofixCiState['openFixPrs'][number] =>
            isPlainRecord(entry) && typeof entry['number'] === 'number',
        )
      : [],
  };
}

export function ciStateIdentityMatches(
  state: Pick<AutofixCiState, 'host' | 'owner' | 'repo'>,
  identity: Pick<ResolvedGitHubRepo, 'host' | 'owner' | 'repo'>,
): boolean {
  return (
    state.host.toLowerCase() === identity.host.toLowerCase() &&
    state.owner.toLowerCase() === identity.owner.toLowerCase() &&
    state.repo.toLowerCase() === identity.repo.toLowerCase()
  );
}

export function readCiStateForRepo(
  statePath: string,
  identity: Pick<ResolvedGitHubRepo, 'host' | 'owner' | 'repo'>,
  branch: string,
): AutofixCiState | null {
  const state = readCiState(statePath);
  if (
    state &&
    ciStateIdentityMatches(state, identity) &&
    state.branch === branch
  ) {
    return state;
  }
  return null;
}

/**
 * Like `readCiStateForRepo`, but refuses to silently replace a state file that
 * belongs to another GitHub host/owner/repo. Every command that may write
 * state must load through this path so one repository cannot overwrite
 * another's attempts, cooldowns, open PRs, or active worktree pointer.
 */
export function readCiStateForRepoOrRefuse(
  statePath: string,
  identity: Pick<ResolvedGitHubRepo, 'host' | 'owner' | 'repo'>,
  branch: string,
): AutofixCiState | null {
  const state = readCiState(statePath);
  if (!state) return null;
  if (!ciStateIdentityMatches(state, identity)) {
    throw new AutofixCiRefusal(
      'invalid_config',
      `State file ${statePath} belongs to ${state.host}/${state.owner}/${state.repo}; refusing to overwrite it for ${identity.host}/${identity.owner}/${identity.repo}.`,
    );
  }
  return state.branch === branch ? state : null;
}

/**
 * Finds the most recently updated persisted branch state matching `identity`
 * without touching the network or creating `.qwen/tmp`.
 */
export function detectPersistedStateBranch(
  root: string,
  identity: Pick<ResolvedGitHubRepo, 'host' | 'owner' | 'repo'>,
): string | null {
  let tmpDir: string;
  try {
    tmpDir = assertSafeQwenTmpAncestors(realpathSync.native(root));
  } catch {
    return null;
  }
  let entries: string[];
  try {
    entries = readdirSync(tmpDir);
  } catch {
    return null;
  }
  let bestBranch: string | null = null;
  let bestTs = -1;
  for (const name of entries) {
    if (!name.startsWith('autofix-ci-') || !name.endsWith('-state.json')) {
      continue;
    }
    const state = readCiState(join(tmpDir, name));
    if (!state || !ciStateIdentityMatches(state, identity) || !state.branch) {
      continue;
    }
    const ts = Math.max(
      Date.parse(state.lastProbe?.checkedAt ?? '') || 0,
      Date.parse(state.activeWorktree?.preparedAt ?? '') || 0,
    );
    if (ts >= bestTs) {
      bestTs = ts;
      bestBranch = state.branch;
    }
  }
  return bestBranch;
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
    let createdFd: number | null = null;
    try {
      const fd = openSync(
        paths.lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NO_FOLLOW,
        0o600,
      );
      createdFd = fd;
      try {
        writeFileSync(fd, token);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (createdFd !== null && !acquired) {
        try {
          unlinkSync(paths.lockPath);
        } catch {
          // Best-effort cleanup of a partially written lock.
        }
      }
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
    const transportProtocols = new Set([
      'ssh:',
      'git+ssh:',
      'ssh+git:',
      'git:',
    ]);
    // A transport port (e.g. SSH :2222) stays in Git's own remote URL; the
    // web/API host is always the bare hostname. Explicit HTTP(S) ports survive.
    const hostPart =
      url.port && !transportProtocols.has(url.protocol)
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
  const requestedHost = opts.host
    ? normalizeGhHostForUrl(opts.host)
    : undefined;
  if (requestedHost && !HOSTNAME_RE.test(requestedHost)) {
    throw new AutofixCiRefusal(
      'invalid_config',
      `Invalid --host "${opts.host}"`,
    );
  }
  const parsedRemotes: Array<{
    name: string;
    host: string;
    owner: string;
    repo: string;
  }> = [];
  let matchedRemote = remoteCandidates[0] ?? 'origin';
  let fromRemote: { host: string; owner: string; repo: string } | null = null;
  let hostMatched = false;
  for (const name of remoteCandidates) {
    const url = gitOpt('-C', root, 'remote', 'get-url', name);
    const rawUrls = (
      gitOpt(
        '-C',
        root,
        'config',
        '--local',
        '--get-all',
        `remote.${name}.url`,
      ) ?? ''
    )
      .split('\n')
      .map((value) => value.trim())
      .filter(Boolean);
    const parsed =
      (url ? parseGitHubRemoteUrl(url) : null) ??
      rawUrls
        .map((value) => parseGitHubRemoteUrl(value))
        .find((value) => value !== null) ??
      null;
    if (!parsed) continue;
    parsedRemotes.push({ name, ...parsed });
    if (
      requestedHost &&
      !hostMatched &&
      parsed.host.toLowerCase() === requestedHost.toLowerCase()
    ) {
      matchedRemote = name;
      fromRemote = parsed;
      hostMatched = true;
    }
    if (!fromRemote) {
      matchedRemote = name;
      fromRemote = parsed;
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
    let exactRemote = '';
    let exactHost: string | undefined;
    for (const remote of parsedRemotes) {
      if (
        remote.owner.toLowerCase() === owner.toLowerCase() &&
        remote.repo.toLowerCase() === repo.toLowerCase() &&
        (!requestedHost ||
          remote.host.toLowerCase() === requestedHost.toLowerCase())
      ) {
        exactRemote = remote.name;
        exactHost = remote.host;
        break;
      }
    }
    if (!exactRemote) {
      const fallback = requestedHost
        ? parsedRemotes.find(
            (remote) =>
              remote.host.toLowerCase() === requestedHost.toLowerCase(),
          )
        : parsedRemotes.find((remote) => remote.name === matchedRemote);
      exactRemote = fallback?.name ?? matchedRemote;
      exactHost = fallback?.host ?? fromRemote?.host;
    }
    const host = requestedHost ?? exactHost ?? 'github.com';
    if (!HOSTNAME_RE.test(host)) {
      throw new AutofixCiRefusal(
        'invalid_config',
        `Invalid --host "${opts.host}"`,
      );
    }
    return { host, owner, repo, remote: exactRemote };
  }

  if (!fromRemote) {
    throw new AutofixCiRefusal(
      'invalid_config',
      'Could not resolve GitHub owner/repo from git remotes; pass --repo owner/repo',
      undefined,
      'unconfigured-remote',
    );
  }
  const host = requestedHost ?? fromRemote.host;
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
    .filter((line) => isValidRemoteName(line));
}
