/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { accessSync, constants, mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realpathNearestExisting } from '../utils/paths.js';

export const EXECUTION_POLICY_ENABLED_ENV =
  'QWEN_CODE_EXECUTION_POLICY_ENABLED';
export const EXECUTION_POLICY_FILESYSTEM_ENV =
  'QWEN_CODE_EXECUTION_POLICY_FILESYSTEM';
export const EXECUTION_POLICY_SESSION_ROOT_ENV =
  'QWEN_CODE_EXECUTION_POLICY_SESSION_ROOT';
export const EXECUTION_POLICY_WRITABLE_PATHS_ENV =
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_PATHS';
export const EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV =
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS';
export const EXECUTION_POLICY_WRITABLE_ROOTS_ENV =
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_ROOTS';
export const EXECUTION_POLICY_TEMP_DIR_ENV =
  'QWEN_CODE_EXECUTION_POLICY_TEMP_DIR';
export const EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV =
  'QWEN_CODE_EXECUTION_POLICY_TEMP_CWD_SUBDIR';
export const EXECUTION_POLICY_BWRAP_PATH_ENV =
  'QWEN_CODE_EXECUTION_POLICY_BWRAP_PATH';

export const EXECUTION_POLICY_OPERATOR_ENV_KEYS = Object.freeze([
  EXECUTION_POLICY_ENABLED_ENV,
  EXECUTION_POLICY_FILESYSTEM_ENV,
  EXECUTION_POLICY_SESSION_ROOT_ENV,
  EXECUTION_POLICY_WRITABLE_PATHS_ENV,
  EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV,
  EXECUTION_POLICY_WRITABLE_ROOTS_ENV,
  EXECUTION_POLICY_TEMP_DIR_ENV,
  EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV,
  EXECUTION_POLICY_BWRAP_PATH_ENV,
] as const);

const SCRUBBED_CONTROL_PLANE_ENV_KEYS = Object.freeze([
  ...EXECUTION_POLICY_OPERATOR_ENV_KEYS,
  'QWEN_SERVER_TOKEN',
  'QWEN_DAEMON_TOKEN',
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
] as const);

const DEFAULT_BWRAP_PATH = '/usr/bin/bwrap';
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['', '0', 'false', 'no', 'off']);

export type ExecutionPolicyFilesystem = 'read-only';

/**
 * Generic, OS-agnostic declarative command execution policy.
 *
 * Supports static absolute writable paths as well as session-scoped relative
 * subdirectories anchored at a trusted `sessionRoot` (falling back to command
 * `cwd` only when `sessionRoot` is omitted), so a multi-session host process
 * can keep writable output directories fixed even when commands execute inside
 * subdirectories.
 */
export interface CommandExecutionPolicy {
  readonly enabled: boolean;
  readonly filesystem: ExecutionPolicyFilesystem;
  /**
   * Trusted session base directory used to resolve `writableCwdSubdirs` and
   * `tempCwdSubdir`. When set, changing command `cwd` (e.g. into a subdir)
   * does not shift or expand writable directories.
   */
  readonly sessionRoot?: string;
  readonly writablePaths: readonly string[];
  /** Relative subdirectories under `sessionRoot` (or `cwd`) granted write access. */
  readonly writableCwdSubdirs?: readonly string[];
  /**
   * Optional root prefixes that `sessionRoot` (or `cwd`) and resolved writable
   * subdirectories must remain within.
   */
  readonly writableRootPrefixes?: readonly string[];
  readonly tempDir?: string;
  /** Relative subdirectory under `sessionRoot` (or `cwd`) bind-mounted onto `/tmp`. */
  readonly tempCwdSubdir?: string;
  readonly bwrapPath?: string;
  readonly failClosed: boolean;
}

export interface CommandLaunchSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
}

export interface WrappedCommandLaunch {
  readonly executable: string;
  readonly args: string[];
  readonly env: Record<string, string | undefined>;
  readonly isolated: boolean;
}

export interface ExecutionPolicyRuntimeDeps {
  readonly platform?: NodeJS.Platform;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly statSync?: typeof statSync;
  readonly accessSync?: typeof accessSync;
  readonly mkdirSync?: typeof mkdirSync;
  readonly canonicalizePath?: (filePath: string) => string;
}

function parseBooleanSwitch(raw: string | undefined, envName: string): boolean {
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }
  throw new Error(
    `Invalid boolean value "${raw}" for ${envName}. Expected one of 1/true/yes/on or 0/false/no/off.`,
  );
}

function splitDelimitedList(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(new RegExp(`[${path.delimiter},]`))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function isPosixRootPath(filePath: string): boolean {
  return path.posix.normalize(filePath) === '/';
}

/**
 * Check whether `candidate` is inside `parent` using POSIX path semantics.
 * When `strict` is true, `candidate === parent` is rejected.
 */
function isPosixContainedPath(
  parent: string,
  candidate: string,
  strict: boolean,
): boolean {
  const normParent = path.posix.normalize(parent);
  const normCandidate = path.posix.normalize(candidate);
  const rel = path.posix.relative(normParent, normCandidate);
  if (rel === '') {
    return !strict;
  }
  return rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel);
}

function assertValidPosixAbsolutePath(rawPath: string, label: string): void {
  if (!rawPath || rawPath.includes('\0') || !path.posix.isAbsolute(rawPath)) {
    throw new Error(
      `Invalid ${label} "${rawPath}": expected a non-empty absolute POSIX path without NUL bytes.`,
    );
  }
}

function assertValidRelativeSubdir(subdir: string, label: string): void {
  if (
    !subdir ||
    subdir.includes('\0') ||
    path.posix.isAbsolute(subdir) ||
    subdir.includes('\\')
  ) {
    throw new Error(
      `Invalid ${label} "${subdir}": expected a non-empty relative subdirectory name.`,
    );
  }
  const normalized = path.posix.normalize(subdir);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(
      `Invalid ${label} "${subdir}": subdirectory must stay strictly within its base directory.`,
    );
  }
}

function normalizePosixWritablePath(
  rawPath: string,
  label: string,
  canonicalize: (filePath: string) => string,
): string {
  assertValidPosixAbsolutePath(rawPath, label);
  const canonical = path.posix.normalize(canonicalize(rawPath));
  assertValidPosixAbsolutePath(canonical, label);
  if (isPosixRootPath(canonical)) {
    throw new Error(
      `Invalid ${label} "${rawPath}": filesystem root cannot be writable under read-only execution policy.`,
    );
  }
  return canonical;
}

function resolveStrictContainedSubdir(
  canonicalBaseDir: string,
  subdir: string,
  label: string,
  canonicalRoots: readonly string[],
  canonicalize: (filePath: string) => string,
): string {
  assertValidRelativeSubdir(subdir, label);
  if (
    canonicalRoots.length > 0 &&
    !canonicalRoots.some((root) =>
      isPosixContainedPath(root, canonicalBaseDir, false),
    )
  ) {
    throw new Error(
      `Command execution policy rejected ${label} for base directory "${canonicalBaseDir}": directory is outside configured writableRootPrefixes.`,
    );
  }
  const candidate = path.posix.resolve(canonicalBaseDir, subdir);
  const canonical = path.posix.normalize(canonicalize(candidate));
  assertValidPosixAbsolutePath(canonical, label);
  if (
    isPosixRootPath(canonical) ||
    !isPosixContainedPath(canonicalBaseDir, canonical, true)
  ) {
    throw new Error(
      `Invalid ${label} "${subdir}": resolved path "${canonical}" must be a strict subdirectory of "${canonicalBaseDir}".`,
    );
  }
  if (
    canonicalRoots.length > 0 &&
    !canonicalRoots.some((root) => isPosixContainedPath(root, canonical, true))
  ) {
    throw new Error(
      `Invalid ${label} "${subdir}": resolved path "${canonical}" must be strictly inside writableRootPrefixes.`,
    );
  }
  return canonical;
}

/**
 * Resolve operator-configured execution policy from the process environment.
 * Returns `undefined` when the policy is not enabled (default behavior).
 */
export function resolveCommandExecutionPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CommandExecutionPolicy | undefined {
  const enabled = parseBooleanSwitch(
    env[EXECUTION_POLICY_ENABLED_ENV],
    EXECUTION_POLICY_ENABLED_ENV,
  );
  if (!enabled) {
    return undefined;
  }

  const rawFs = (env[EXECUTION_POLICY_FILESYSTEM_ENV] ?? 'read-only')
    .trim()
    .toLowerCase();
  if (rawFs !== 'read-only') {
    throw new Error(
      `Unsupported ${EXECUTION_POLICY_FILESYSTEM_ENV} value "${rawFs}". Only "read-only" is supported.`,
    );
  }

  const rawSessionRoot = env[EXECUTION_POLICY_SESSION_ROOT_ENV]?.trim();
  const writablePaths = splitDelimitedList(
    env[EXECUTION_POLICY_WRITABLE_PATHS_ENV],
  );
  const writableCwdSubdirs = splitDelimitedList(
    env[EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS_ENV],
  );
  const writableRootPrefixes = splitDelimitedList(
    env[EXECUTION_POLICY_WRITABLE_ROOTS_ENV],
  );
  const rawTempDir = env[EXECUTION_POLICY_TEMP_DIR_ENV]?.trim();
  const rawTempCwdSubdir = env[EXECUTION_POLICY_TEMP_CWD_SUBDIR_ENV]?.trim();
  const rawBwrapPath = env[EXECUTION_POLICY_BWRAP_PATH_ENV]?.trim();

  return Object.freeze({
    enabled: true,
    filesystem: 'read-only',
    ...(rawSessionRoot ? { sessionRoot: rawSessionRoot } : {}),
    writablePaths: Object.freeze(writablePaths),
    ...(writableCwdSubdirs.length > 0
      ? { writableCwdSubdirs: Object.freeze(writableCwdSubdirs) }
      : {}),
    ...(writableRootPrefixes.length > 0
      ? { writableRootPrefixes: Object.freeze(writableRootPrefixes) }
      : {}),
    ...(rawTempDir ? { tempDir: rawTempDir } : {}),
    ...(rawTempCwdSubdir ? { tempCwdSubdir: rawTempCwdSubdir } : {}),
    ...(rawBwrapPath ? { bwrapPath: rawBwrapPath } : {}),
    failClosed: true,
  });
}

/**
 * Resolve the effective active execution policy from an explicit session policy
 * or the operator environment. Returns `undefined` when disabled.
 */
export function resolveActiveExecutionPolicy(
  explicitPolicy?: CommandExecutionPolicy,
  env: NodeJS.ProcessEnv = process.env,
): CommandExecutionPolicy | undefined {
  // An explicit enabled session policy takes precedence; however, an explicit
  // `{ enabled: false }` must never suppress an operator-enabled env policy.
  if (explicitPolicy?.enabled) {
    return explicitPolicy;
  }
  const envPolicy = resolveCommandExecutionPolicyFromEnv(env);
  return envPolicy?.enabled ? envPolicy : undefined;
}

/**
 * Resolve the effective execution policy anchored to a trusted `sessionRoot`.
 *
 * When a policy is active (either explicitly provided or configured via
 * operator environment variables) and does not already specify a `sessionRoot`,
 * binds `sessionRoot` so subsequent command `cwd` changes (e.g. into a
 * subdirectory) never shift writable output directories. Returns `undefined`
 * when no execution policy is enabled.
 */
export function resolveSessionExecutionPolicy(
  explicitPolicy: CommandExecutionPolicy | undefined,
  sessionRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CommandExecutionPolicy | undefined {
  const active = resolveActiveExecutionPolicy(explicitPolicy, env);
  if (!active) {
    return undefined;
  }
  const trimmedRoot = sessionRoot?.trim();
  if (!trimmedRoot || active.sessionRoot) {
    return active;
  }
  return Object.freeze({
    ...active,
    sessionRoot: trimmedRoot,
  });
}

/**
 * Update a config's `sessionRoot` and anchored `executionPolicy.sessionRoot`
 * when a session's working directory relocates from `oldDir` to `newDir`.
 */
export function relocateShellExecutionPolicy<
  T extends { sessionRoot?: string; executionPolicy?: CommandExecutionPolicy },
>(current: T, oldDir: string, newDir: string): T {
  const moveRoot = current.sessionRoot === oldDir;
  const movePolicyRoot = current.executionPolicy?.sessionRoot === oldDir;
  if (!moveRoot && !movePolicyRoot) {
    return current;
  }
  return {
    ...current,
    ...(moveRoot ? { sessionRoot: newDir } : {}),
    ...(movePolicyRoot && current.executionPolicy
      ? {
          executionPolicy: Object.freeze({
            ...current.executionPolicy,
            sessionRoot: newDir,
          }),
        }
      : {}),
  };
}

function scrubChildEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...env };
  for (const key of SCRUBBED_CONTROL_PLANE_ENV_KEYS) {
    delete next[key];
  }
  return next;
}

function resolveVerifiedBwrapPath(
  configuredPath: string | undefined,
  deps: Required<
    Pick<
      ExecutionPolicyRuntimeDeps,
      'statSync' | 'accessSync' | 'canonicalizePath'
    >
  >,
): string {
  const requested = configuredPath?.trim() || DEFAULT_BWRAP_PATH;
  assertValidPosixAbsolutePath(requested, 'bwrapPath');

  let canonical: string;
  try {
    canonical = path.posix.normalize(deps.canonicalizePath(requested));
    assertValidPosixAbsolutePath(canonical, 'bwrapPath');
    const stat = deps.statSync(canonical);
    if (!stat.isFile()) {
      throw new Error(`"${canonical}" is not a regular file.`);
    }
    if ((stat.mode & 0o6000) !== 0) {
      throw new Error(
        `"${canonical}" must not have setuid or setgid mode bits.`,
      );
    }
    if ((stat.mode & 0o022) !== 0) {
      throw new Error(
        `"${canonical}" must not be group-writable or world-writable.`,
      );
    }
    deps.accessSync(canonical, constants.X_OK);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Command execution policy requires an executable, non-setuid bwrap binary at "${requested}" (fail-closed): ${detail}`,
    );
  }

  return canonical;
}

/**
 * Wrap a child command launch with the active command execution policy.
 *
 * Security scope & boundaries:
 * - Enforces **filesystem write integrity** on Linux via Bubblewrap (`bwrap`):
 *   read-only root (`--ro-bind / /`), explicit writable bind mounts, isolated
 *   `/dev/shm`, and `--unshare-user --cap-drop ALL --die-with-parent`.
 * - Omits `--unshare-pid --proc /proc` for K8s/OCI `maskedPaths` compatibility
 *   and preserves the parent UID. Consequently, direct child env scrubbing is
 *   **defense-in-depth (best-effort)** and is NOT a credential or process
 *   isolation boundary — same-UID children can still inspect host
 *   `/proc/<pid>/environ` or signal same-UID processes.
 * - Uses `--dev-bind /dev /dev` for PTY compatibility, relying on container
 *   device cgroups and minimal container `/dev` (not intended as a bare-host
 *   UID 0 block-device boundary).
 * - When disabled (the default), returns the launch unchanged with zero OS
 *   probing or side effects across Linux, macOS, and Windows.
 * - When enabled on unsupported platforms (macOS/Windows) or when `bwrap` is
 *   unavailable, throws an error (fail-closed) rather than silently falling
 *   back to an unisolated shell.
 */
export function wrapCommandWithExecutionPolicy(
  launch: CommandLaunchSpec,
  explicitPolicy?: CommandExecutionPolicy,
  runtimeDeps: ExecutionPolicyRuntimeDeps = {},
): WrappedCommandLaunch {
  const processEnv = runtimeDeps.processEnv ?? process.env;
  const policy = resolveActiveExecutionPolicy(explicitPolicy, processEnv);

  if (!policy) {
    return {
      executable: launch.executable,
      args: [...launch.args],
      env: { ...launch.env },
      isolated: false,
    };
  }

  if (policy.filesystem !== 'read-only') {
    throw new Error(
      `Unsupported command execution policy filesystem "${String(policy.filesystem)}".`,
    );
  }

  const platform = runtimeDeps.platform ?? os.platform();
  if (platform !== 'linux') {
    if (policy.failClosed) {
      throw new Error(
        `Command execution policy is not supported on platform "${platform}" (fail-closed).`,
      );
    }
    return {
      executable: launch.executable,
      args: [...launch.args],
      env: scrubChildEnv(launch.env),
      isolated: false,
    };
  }

  const deps = {
    statSync: runtimeDeps.statSync ?? statSync,
    accessSync: runtimeDeps.accessSync ?? accessSync,
    mkdirSync: runtimeDeps.mkdirSync ?? mkdirSync,
    canonicalizePath: runtimeDeps.canonicalizePath ?? realpathNearestExisting,
  };

  const bwrap = resolveVerifiedBwrapPath(policy.bwrapPath, deps);

  assertValidPosixAbsolutePath(launch.cwd, 'cwd');
  const canonicalCwd = path.posix.normalize(deps.canonicalizePath(launch.cwd));
  assertValidPosixAbsolutePath(canonicalCwd, 'cwd');

  const canonicalRoots = (policy.writableRootPrefixes ?? []).map((root) =>
    normalizePosixWritablePath(
      root,
      'writableRootPrefixes entry',
      deps.canonicalizePath,
    ),
  );

  // Anchor relative writable subdirectories to trusted `sessionRoot` when
  // configured so changing command `cwd` (e.g. into a subdirectory) neither
  // shifts output directories nor grants write access to unintended paths.
  let canonicalBaseDir = canonicalCwd;
  if (policy.sessionRoot) {
    canonicalBaseDir = normalizePosixWritablePath(
      policy.sessionRoot,
      'sessionRoot',
      deps.canonicalizePath,
    );
  }

  const uniqueWritablePaths: string[] = [];
  const seenWritable = new Set<string>();
  const dirsToCreate: string[] = [];
  const addWritable = (canonical: string): void => {
    if (!seenWritable.has(canonical)) {
      seenWritable.add(canonical);
      uniqueWritablePaths.push(canonical);
    }
  };

  // Validate ALL writable paths, subdirectories, and temp dir BEFORE creating
  // any host directories so invalid policies never leave stray side effects.
  for (const rawWritable of policy.writablePaths) {
    addWritable(
      normalizePosixWritablePath(
        rawWritable,
        'writablePaths entry',
        deps.canonicalizePath,
      ),
    );
  }

  for (const subdir of policy.writableCwdSubdirs ?? []) {
    const resolved = resolveStrictContainedSubdir(
      canonicalBaseDir,
      subdir,
      'writableCwdSubdirs entry',
      canonicalRoots,
      deps.canonicalizePath,
    );
    dirsToCreate.push(resolved);
    addWritable(resolved);
  }

  let canonicalTempDir: string | undefined;
  if (policy.tempCwdSubdir) {
    canonicalTempDir = resolveStrictContainedSubdir(
      canonicalBaseDir,
      policy.tempCwdSubdir,
      'tempCwdSubdir',
      canonicalRoots,
      deps.canonicalizePath,
    );
    dirsToCreate.push(canonicalTempDir);
  } else if (policy.tempDir) {
    canonicalTempDir = normalizePosixWritablePath(
      policy.tempDir,
      'tempDir',
      deps.canonicalizePath,
    );
    dirsToCreate.push(canonicalTempDir);
  }

  // Reject a bwrap binary placed inside any writable directory or temp dir so
  // an isolated child cannot overwrite bwrap before the next invocation.
  const allWritableDirs = canonicalTempDir
    ? [...uniqueWritablePaths, canonicalTempDir]
    : uniqueWritablePaths;
  for (const writableDir of allWritableDirs) {
    if (isPosixContainedPath(writableDir, bwrap, false)) {
      throw new Error(
        `Command execution policy rejected bwrap binary "${bwrap}": binary must not reside inside a writable directory ("${writableDir}").`,
      );
    }
  }

  for (const dirPath of dirsToCreate) {
    deps.mkdirSync(dirPath, { recursive: true });
  }

  // Omit `--unshare-pid --proc /proc` so bwrap works inside K8s/OCI containers
  // whose `/proc` has maskedPaths overmounts (Linux rejects mounting a fresh
  // procfs in an unprivileged userns when /proc is partially masked).
  // `--ro-bind / /` preserves the container's already-isolated `/proc`.
  const bwrapArgs: string[] = [
    '--unshare-user',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev-bind',
    '/dev',
    '/dev',
    '--tmpfs',
    '/dev/shm',
  ];

  // Bind session tempDir onto /tmp before writablePaths so any writable path
  // under /tmp is not shadowed by the /tmp mount.
  if (canonicalTempDir) {
    bwrapArgs.push('--bind', canonicalTempDir, '/tmp');
  }

  for (const writable of uniqueWritablePaths) {
    bwrapArgs.push('--bind', writable, writable);
  }

  bwrapArgs.push(
    '--chdir',
    canonicalCwd,
    '--',
    launch.executable,
    ...launch.args,
  );

  return {
    executable: bwrap,
    args: bwrapArgs,
    env: scrubChildEnv(launch.env),
    isolated: true,
  };
}
